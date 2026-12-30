/**
 * A task asked from a thread answers in that thread: `ncl tasks create` records
 * the host-verified thread, and delivery puts the task's sends to that chat back
 * into it, falling back to the chat's top level once if the thread is gone.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  return {
    ...actual,
    DATA_DIR: '/tmp/nanoclaw-test-origin-thread',
    GROUPS_DIR: '/tmp/nanoclaw-test-origin-thread/groups',
  };
});

const TEST_DIR = '/tmp/nanoclaw-test-origin-thread';

import { ThreadNotFoundError, markThreadNotFound } from './channels/adapter.js';
import { parseArgv } from './cli/parse-argv.js';
import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createPendingQuestion,
  getPendingQuestion,
  initTestDb,
  runMigrations,
} from './db/index.js';
import { getSession } from './db/sessions.js';
import { deliverSessionMessages, registerPostDeliveryHook, setDeliveryAdapter } from './delivery.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { createDestination } from './modules/agent-to-agent/db/agent-destinations.js';
import { notifyAgent } from './modules/approvals/primitive.js';
import { createScheduledTask, prepareScheduledTask } from './modules/scheduling/create.js';
import { parseTaskContent } from './modules/scheduling/task-content.js';
import { resolveSession, sessionDir, withMailboxSession } from './session-manager.js';
import type { Session } from './types.js';
import './cli/delivery-action.js';
import './cli/resources/tasks.js';

function now(): string {
  return new Date().toISOString();
}

async function addChat(id: string, platformId: string): Promise<void> {
  await createMessagingGroup({
    id,
    channel_type: 'slack',
    platform_id: platformId,
    name: id,
    is_group: 1,
    unknown_sender_policy: 'public',
    created_at: now(),
  });
}

function outbound(session: Session, id: string, row: Record<string, unknown>): void {
  const db = new Database(outboundDbPath(session.agent_group_id, session.id));
  db.prepare(
    `INSERT INTO messages_out (id, timestamp, kind, platform_id, channel_type, thread_id, in_reply_to, content)
     VALUES (@id, datetime('now'), @kind, @platform_id, @channel_type, @thread_id, @in_reply_to, @content)`,
  ).run({ id, kind: 'chat', platform_id: null, channel_type: null, thread_id: null, in_reply_to: null, ...row });
  db.close();
}

function inbound(session: Session, id: string, platformId: string, threadId: string | null, kind = 'chat'): void {
  const db = new Database(inboundDbPath(session.agent_group_id, session.id));
  db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content)
     VALUES (?, 1000, ?, datetime('now'), 'completed', ?, 'slack', ?, '{}')`,
  ).run(id, kind, platformId, threadId);
  db.close();
}

async function delivered(session: Session): Promise<Set<string>> {
  return withMailboxSession(session.agent_group_id, session.id, (mailbox) => mailbox.getDeliveredIds());
}

/** Runs `ncl tasks create [flags]` as the agent of `session` would, through the real cli_request delivery action. */
async function createTaskFrom(session: Session, inReplyTo: string | null, ...flags: string[]) {
  const { command, args } = parseArgv([
    ...['tasks', 'create', '--prompt', 'check the build', '--process-after', '2099-01-01T00:00:00Z'],
    ...flags,
  ]);
  outbound(session, 'cli-1', {
    kind: 'system',
    content: JSON.stringify({ action: 'cli_request', requestId: 'cli-1', command, args, inReplyTo }),
  });
  recordingAdapter();
  await deliverSessionMessages(session);
  const response = await withMailboxSession(session.agent_group_id, session.id, (mailbox) =>
    mailbox.getInboundHistory(10).find((m) => m.content.includes('cli_response')),
  );
  const frame = (
    JSON.parse(response!.content) as { frame: { ok: boolean; data: { series_id: string; session_id: string } } }
  ).frame;
  expect(frame.ok).toBe(true);
  const task = await withMailboxSession(session.agent_group_id, frame.data.session_id, (mailbox) =>
    parseTaskContent(mailbox.getTask(frame.data.series_id)!.content),
  );
  return { ...task, session: (await getSession(frame.data.session_id))! };
}

async function taskSession(origin: {
  originSessionId?: string;
  originThreadId?: string;
  originMessagingGroupId?: string;
}): Promise<Session> {
  const prepared = prepareScheduledTask({ prompt: 'check the build', processAfter: '2099-01-01T00:00:00Z' });
  const { session } = await createScheduledTask(
    'ag-1',
    prepared,
    { originSessionId: origin.originSessionId },
    { threadId: origin.originThreadId, messagingGroupId: origin.originMessagingGroupId },
  );
  return (await getSession(session.id))!;
}

type Call = { threadId: string | null; content: Record<string, unknown>; deliveryId?: string; files?: string[] };

function recordingAdapter(fail?: (threadId: string | null) => unknown): Call[] {
  const calls: Call[] = [];
  setDeliveryAdapter({
    async deliver(_channelType, _platformId, threadId, _kind, content, files, _instance, deliveryId) {
      calls.push({ threadId, content: JSON.parse(content), deliveryId, files: files?.map((f) => f.filename) });
      const err = fail?.(threadId);
      if (err) throw err;
      return 'platform-id';
    },
  });
  return calls;
}

// What a post-delivery hook (a channel's file upload, say) is told about each send.
const hooked: Array<{ id: string; threadId: string | null }> = [];
registerPostDeliveryHook((msg) => void hooked.push({ id: msg.id, threadId: msg.threadId }));

const threadGone = (threadId: string | null) =>
  threadId === 'T-origin' ? markThreadNotFound(Object.assign(new Error('thread_not_found'), { code: 'x' })) : undefined;

beforeEach(async () => {
  hooked.length = 0;
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({ id: 'ag-1', name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
  await addChat('mg-1', 'slack:C1');
  await addChat('mg-2', 'slack:C2');
  // Wiring a chat gives its agent a destination for it; a task session sends through that.
  await createDestination({
    agent_group_id: 'ag-1',
    local_name: 'home',
    target_type: 'channel',
    target_id: 'mg-1',
    created_at: now(),
  });
});

afterEach(async () => {
  await closeDb();
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('ncl tasks create records the thread it was asked from', () => {
  it('a per-thread session records its own thread and chat', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', 'T-origin', 'per-thread');
    const task = await createTaskFrom(session, null);
    expect(task).toMatchObject({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
  });

  it("a shared session records the thread of the host's own row for the message being answered", async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    inbound(session, 'in-1', 'slack:C1', 'T-origin');
    const task = await createTaskFrom(session, 'in-1');
    expect(task).toMatchObject({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
  });

  it("takes no thread from a row of another chat, or a row the session doesn't have", async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    inbound(session, 'in-other', 'slack:C2', 'T-other');
    expect((await createTaskFrom(session, 'in-other')).originThreadId).toBeNull();
  });

  it('takes no thread from a row that is not a chat message, such as an answered question', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    inbound(session, 'qr-1', 'slack:C1', 'T-question', 'system');
    expect((await createTaskFrom(session, 'qr-1')).originThreadId).toBeNull();
  });

  it("a per-thread session answering another chat's message records no thread", async () => {
    // An agent-shared wiring can reuse a per-thread session for a message from another chat.
    const { session } = await resolveSession('ag-1', 'mg-1', 'T-origin', 'per-thread');
    inbound(session, 'in-other', 'slack:C2', 'T-other');
    expect((await createTaskFrom(session, 'in-other')).originThreadId).toBeNull();
  });

  it('a per-thread session answering a host note, such as an approval result, records its own thread', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', 'T-origin', 'per-thread');
    await notifyAgent(session, 'Approved and sent');
    const db = new Database(inboundDbPath(session.agent_group_id, session.id));
    const note = db.prepare("SELECT id FROM messages_in WHERE channel_type = 'agent'").get() as { id: string };
    db.close();
    const task = await createTaskFrom(session, note.id);
    expect(task).toMatchObject({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
  });

  it('a made-up message id gives no thread', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    expect((await createTaskFrom(session, 'no-such-row')).originThreadId).toBeNull();
  });
});

describe('ncl tasks create --top-level answers at the top level of the chat it was asked from', () => {
  /** Where a run's send to the chat it was asked from lands. */
  async function sendFrom(task: { session: Session }): Promise<string | null> {
    outbound(task.session, 'out-1', { platform_id: 'slack:C1', channel_type: 'slack', content: '{"text":"done"}' });
    const calls = recordingAdapter();
    await deliverSessionMessages(task.session);
    expect(calls).toHaveLength(1);
    return calls[0].threadId;
  }

  it.each<{ flags: string[] }>([{ flags: [] }, { flags: ['--top-level', 'false'] }])(
    'without it ($flags), a task from a thread answers in that thread',
    async ({ flags }) => {
      const { session } = await resolveSession('ag-1', 'mg-1', 'T-origin', 'per-thread');
      const task = await createTaskFrom(session, null, ...flags);
      expect(task).toMatchObject({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
      expect(await sendFrom(task)).toBe('T-origin');
    },
  );

  it('from a per-thread session', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', 'T-origin', 'per-thread');
    const task = await createTaskFrom(session, null, '--top-level');
    expect(task).toMatchObject({ originThreadId: null, originMessagingGroupId: 'mg-1' });
    expect(await sendFrom(task)).toBeNull();
  });

  it('from a shared session answering a message in a thread', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    inbound(session, 'in-1', 'slack:C1', 'T-origin');
    const task = await createTaskFrom(session, 'in-1', '--top-level', 'true');
    expect(task).toMatchObject({ originThreadId: null, originMessagingGroupId: 'mg-1' });
    expect(await sendFrom(task)).toBeNull();
  });

  it('changes nothing in a chat without threads', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    inbound(session, 'in-1', 'slack:C1', null);
    const task = await createTaskFrom(session, 'in-1', '--top-level');
    expect(task).toMatchObject({ originThreadId: null, originMessagingGroupId: 'mg-1' });
    expect(await sendFrom(task)).toBeNull();
  });
});

describe('a task run sends back into the thread it was asked from', () => {
  it('puts a send to the origin chat into the origin thread', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    outbound(session, 'out-1', { platform_id: 'slack:C1', channel_type: 'slack', content: '{"text":"done"}' });
    const calls = recordingAdapter();
    await deliverSessionMessages(session);
    expect(calls).toEqual([expect.objectContaining({ threadId: 'T-origin', content: { text: 'done' } })]);
    expect(hooked).toEqual([{ id: 'out-1', threadId: 'T-origin' }]);
  });

  it("finds the origin chat through the origin session when the task didn't record it", async () => {
    const { session: chat } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    const session = await taskSession({ originSessionId: chat.id, originThreadId: 'T-origin' });
    outbound(session, 'out-1', { platform_id: 'slack:C1', channel_type: 'slack', content: '{"text":"done"}' });
    const calls = recordingAdapter();
    await deliverSessionMessages(session);
    expect(calls[0].threadId).toBe('T-origin');
  });

  it('leaves a send to another chat at its top level', async () => {
    await createDestination({
      agent_group_id: 'ag-1',
      local_name: 'other',
      target_type: 'channel',
      target_id: 'mg-2',
      created_at: now(),
    });
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    outbound(session, 'out-1', { platform_id: 'slack:C2', channel_type: 'slack', content: '{"text":"done"}' });
    const calls = recordingAdapter();
    await deliverSessionMessages(session);
    expect(calls[0].threadId).toBeNull();
  });

  it('keeps a thread the send names itself', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    outbound(session, 'out-1', {
      platform_id: 'slack:C1',
      channel_type: 'slack',
      thread_id: 'T-chosen',
      content: '{"text":"done"}',
    });
    const calls = recordingAdapter();
    await deliverSessionMessages(session);
    expect(calls[0].threadId).toBe('T-chosen');
  });
});

describe('a deleted origin thread', () => {
  it('re-posts once at the top level, with a note', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    outbound(session, 'out-1', { platform_id: 'slack:C1', channel_type: 'slack', content: '{"text":"done"}' });
    const calls = recordingAdapter(threadGone);
    await deliverSessionMessages(session);
    expect(calls).toEqual([
      { threadId: 'T-origin', content: { text: 'done' }, deliveryId: `${session.id}:out-1` },
      {
        threadId: null,
        content: { text: '_(Posted here because the original thread was deleted.)_\n\ndone' },
        // The same delivery: a split reply's saved progress is kept per thread and text, so neither resumes the other.
        deliveryId: `${session.id}:out-1`,
      },
    ]);
    expect((await delivered(session)).has('out-1')).toBe(true);
    expect(hooked).toEqual([{ id: 'out-1', threadId: null }]);
  });

  it('re-posts a files-only send at the top level as is, with no note to split the upload', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    const outboxDir = path.join(sessionDir(session.agent_group_id, session.id), 'outbox', 'out-f');
    fs.mkdirSync(outboxDir, { recursive: true });
    fs.writeFileSync(path.join(outboxDir, 'report.txt'), 'all green');
    outbound(session, 'out-f', { platform_id: 'slack:C1', channel_type: 'slack', content: '{"files":["report.txt"]}' });
    const calls = recordingAdapter(threadGone);
    await deliverSessionMessages(session);
    expect(calls[1]).toEqual({
      threadId: null,
      content: { files: ['report.txt'] },
      deliveryId: `${session.id}:out-f`,
      files: ['report.txt'],
    });
    expect((await delivered(session)).has('out-f')).toBe(true);
  });

  it('re-posts a question card at the top level and forgets the dead thread', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    const question = { type: 'ask_question', questionId: 'q-1', title: 'Pick', question: 'Which?', options: ['A'] };
    outbound(session, 'out-q', { platform_id: 'slack:C1', channel_type: 'slack', content: JSON.stringify(question) });
    const calls = recordingAdapter(threadGone);
    await deliverSessionMessages(session);
    expect(calls[1].content).toMatchObject({
      question: '_(Posted here because the original thread was deleted.)_\n\nWhich?',
      fromAgent: true,
    });
    expect((await getPendingQuestion('q-1'))?.thread_id).toBeNull();
  });

  it("leaves another session's question of the same id alone", async () => {
    const { session: other } = await resolveSession('ag-1', 'mg-1', null, 'shared');
    await createPendingQuestion({
      question_id: 'q-1',
      session_id: other.id,
      message_out_id: 'other-out',
      platform_id: 'slack:C1',
      channel_type: 'slack',
      thread_id: 'T-other',
      title: 'Pick',
      question: 'Which?',
      options: [],
      created_at: now(),
    });
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    const question = { type: 'ask_question', questionId: 'q-1', title: 'Pick', question: 'Which?', options: ['A'] };
    outbound(session, 'out-q', { platform_id: 'slack:C1', channel_type: 'slack', content: JSON.stringify(question) });
    recordingAdapter(threadGone);
    await deliverSessionMessages(session);
    expect(await getPendingQuestion('q-1')).toMatchObject({ session_id: other.id, thread_id: 'T-other' });
  });

  it('keeps the question in its thread until the top-level post lands', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    const question = { type: 'ask_question', questionId: 'q-1', title: 'Pick', question: 'Which?', options: ['A'] };
    outbound(session, 'out-q', { platform_id: 'slack:C1', channel_type: 'slack', content: JSON.stringify(question) });
    let topLevelDown = true;
    recordingAdapter((threadId) => threadGone(threadId) ?? (topLevelDown ? new Error('ratelimited') : undefined));
    await deliverSessionMessages(session);
    expect((await delivered(session)).has('out-q')).toBe(false);
    expect((await getPendingQuestion('q-1'))?.thread_id).toBe('T-origin');

    topLevelDown = false;
    await deliverSessionMessages(session);
    expect((await delivered(session)).has('out-q')).toBe(true);
    expect((await getPendingQuestion('q-1'))?.thread_id).toBeNull();
  });

  it('does not fall back on any other error', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    outbound(session, 'out-1', { platform_id: 'slack:C1', channel_type: 'slack', content: '{"text":"done"}' });
    const calls = recordingAdapter(() => Object.assign(new Error('channel_not_found'), { code: 'channel_not_found' }));
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(1);
    expect((await delivered(session)).has('out-1')).toBe(false);
  });

  it('does not fall back for an edit or a reaction', async () => {
    const session = await taskSession({ originThreadId: 'T-origin', originMessagingGroupId: 'mg-1' });
    outbound(session, 'out-1', {
      platform_id: 'slack:C1',
      channel_type: 'slack',
      content: JSON.stringify({ operation: 'edit', messageId: 'm-1', text: 'fixed' }),
    });
    const calls = recordingAdapter(threadGone);
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(1);
    expect(calls[0].threadId).toBe('T-origin');
  });

  it('does not fall back for a thread the host did not choose', async () => {
    const { session } = await resolveSession('ag-1', 'mg-1', 'T-origin', 'per-thread');
    outbound(session, 'out-1', {
      platform_id: 'slack:C1',
      channel_type: 'slack',
      thread_id: 'T-origin',
      content: '{"text":"done"}',
    });
    const calls = recordingAdapter(() => new ThreadNotFoundError('gone'));
    await deliverSessionMessages(session);
    expect(calls).toHaveLength(1);
  });
});
