import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { findQuestionResponse, getPendingMessages, type MessageInRow } from './db/messages-in.js';
import { writeMessageOut } from './db/messages-out.js';
import {
  agentVisibleMessages,
  DEADLINE_MARGIN_MS,
  isLateQuestionAnswer,
  LATE_ANSWER_GRACE_MS,
} from './late-question-answers.js';
import { extractRouting } from './formatter.js';
import { processQuery, runPollLoop } from './poll-loop.js';
import { MockProvider } from './providers/mock.js';
import type { ProviderEvent } from './providers/types.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

const QUESTION_ID = 'msg-1-question';

/** The row the host's interactive module writes for a card click (src/modules/interactive/index.ts). */
function insertAnswer(writtenAt: Date, questionId = QUESTION_ID, id = `qr-${questionId}`): string {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content)
       VALUES (?, 990, 'system', ?, 'pending', 'telegram:100', 'telegram', NULL, ?)`,
    )
    .run(
      id,
      writtenAt.toISOString(),
      JSON.stringify({
        type: 'question_response',
        questionId,
        selectedOption: 'Start it',
        userId: '100',
      }),
    );
  return id;
}

function ackStatus(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    { status: string } | undefined;
  return row?.status;
}

function row(overrides: Partial<MessageInRow>): MessageInRow {
  return {
    id: 'r',
    kind: 'system',
    timestamp: new Date().toISOString(),
    content: '{}',
    trigger: 1,
    ...overrides,
  } as MessageInRow;
}

describe('isLateQuestionAnswer', () => {
  const now = Date.parse('2026-11-30T15:00:00.000Z');
  const answer = (timestamp: string) =>
    row({ timestamp, content: JSON.stringify({ type: 'question_response', questionId: 'q', selectedOption: 'Yes' }) });

  it('leaves a fresh answer to the tool call that is waiting for it', () => {
    expect(isLateQuestionAnswer(answer(new Date(now - 1000).toISOString()), now)).toBe(false);
  });

  it('counts an answer as late from the end of the grace period, not before', () => {
    expect(isLateQuestionAnswer(answer(new Date(now - LATE_ANSWER_GRACE_MS + 1).toISOString()), now)).toBe(false);
    expect(isLateQuestionAnswer(answer(new Date(now - LATE_ANSWER_GRACE_MS).toISOString()), now)).toBe(true);
  });

  it('counts an answer with an unreadable timestamp as late rather than stranding it', () => {
    expect(isLateQuestionAnswer(answer('not a date'), now)).toBe(true);
  });

  async function postCard(postedAt: Date, expiresAt?: Date): Promise<void> {
    await writeMessageOut({
      id: 'q',
      kind: 'chat-sdk',
      content: JSON.stringify({ type: 'ask_question', questionId: 'q', expiresAt: expiresAt?.toISOString() }),
    });
    getOutboundDb().prepare('UPDATE messages_out SET timestamp = ? WHERE id = ?').run(postedAt.toISOString(), 'q');
  }

  it("goes by the card's deadline, however old the answer, while the card's call may still claim it", async () => {
    await postCard(new Date(now - 3_600_000), new Date(now));
    const old = answer(new Date(now - 3_000_000).toISOString());
    expect(isLateQuestionAnswer(old, now + DEADLINE_MARGIN_MS - 1, now - 4_000_000)).toBe(false);
    expect(isLateQuestionAnswer(old, now + DEADLINE_MARGIN_MS, now - 4_000_000)).toBe(true);
  });

  it('counts even a fresh answer as late when its card was posted before this runner started', async () => {
    await postCard(new Date(now - 60_000), new Date(now + 600_000));
    expect(isLateQuestionAnswer(answer(new Date(now).toISOString()), now, now - 1000)).toBe(true);
  });

  it('never claims other system rows (cli responses, approvals)', () => {
    const old = new Date(now - 3_600_000).toISOString();
    expect(isLateQuestionAnswer(row({ timestamp: old, content: JSON.stringify({ type: 'cli_response' }) }), now)).toBe(
      false,
    );
    expect(isLateQuestionAnswer(row({ timestamp: old, content: 'not json' }), now)).toBe(false);
    expect(isLateQuestionAnswer(row({ kind: 'chat', timestamp: old, content: '{}' }), now)).toBe(false);
  });
});

describe('agentVisibleMessages', () => {
  it('keeps non-system rows, drops live tool responses, and renders a late answer for the agent', () => {
    const now = Date.now();
    const chat = row({ id: 'c', kind: 'chat', content: JSON.stringify({ text: 'hi' }) });
    const cli = row({ id: 'cli', content: JSON.stringify({ type: 'cli_response' }) });
    const late = row({
      id: 'late',
      timestamp: new Date(now - 3_600_000).toISOString(),
      content: JSON.stringify({ type: 'question_response', questionId: 'q', selectedOption: 'Go' }),
    });
    const visible = agentVisibleMessages([chat, cli, late], now);
    expect(visible.map((m) => m.id)).toEqual(['c', 'late']);
    const rendered = JSON.parse(visible[1].content);
    expect(rendered.action).toBe('question_response');
    expect(rendered.status).toBe('late');
    expect(rendered.result.answer).toBe('Go');
  });

  it("replies in a new message's thread, not the old card's", () => {
    const late = row({
      id: 'late',
      thread_id: 'thread-a',
      timestamp: new Date(Date.now() - 3_600_000).toISOString(),
      content: JSON.stringify({ type: 'question_response', questionId: 'q', selectedOption: 'Go' }),
    });
    const chat = row({ id: 'c', kind: 'chat', thread_id: 'thread-b', content: JSON.stringify({ text: 'hi' }) });
    expect(extractRouting(agentVisibleMessages([late, chat])).threadId).toBe('thread-b');
    expect(extractRouting(agentVisibleMessages([late])).threadId).toBe('thread-a');
  });

  it('shows the agent the question the late answer belongs to', async () => {
    await writeMessageOut({
      id: 'q',
      kind: 'chat-sdk',
      content: JSON.stringify({
        type: 'ask_question',
        questionId: 'q',
        title: 'Sign-in',
        question: 'Shall I start?',
        options: [{ label: 'Start it', value: 'Start it' }, { label: 'Not now' }],
      }),
    });
    const late = row({
      timestamp: new Date(Date.now() - 3_600_000).toISOString(),
      content: JSON.stringify({ type: 'question_response', questionId: 'q', selectedOption: 'Start it' }),
    });
    const { result } = JSON.parse(agentVisibleMessages([late])[0].content);
    expect(result.title).toBe('Sign-in');
    expect(result.question).toBe('Shall I start?');
    expect(result.note).toContain('Do not treat it as approval');
  });

  it('shows no answer time rather than "Invalid Date" for an unreadable timestamp', () => {
    const late = row({
      timestamp: 'not a date',
      content: JSON.stringify({ type: 'question_response', questionId: 'q' }),
    });
    expect(JSON.parse(agentVisibleMessages([late])[0].content).result.answeredAt).toBeNull();
  });

  it('maps the answer back to the label the user clicked', async () => {
    await writeMessageOut({
      id: 'q2',
      kind: 'chat-sdk',
      content: JSON.stringify({
        type: 'ask_question',
        questionId: 'q2',
        options: [{ label: 'Yes, start it', value: 'start' }],
      }),
    });
    const late = row({
      timestamp: 'not a date',
      content: JSON.stringify({ type: 'question_response', questionId: 'q2', selectedOption: 'start' }),
    });
    const { result } = JSON.parse(agentVisibleMessages([late])[0].content);
    expect(result.answer).toBe('Yes, start it');
    expect(result.value).toBe('start');
  });
});

describe('poll loop: an answer that arrived after ask_user_question timed out', () => {
  it('hands the stranded answer to the agent and completes it, so the host stops counting it as due', async () => {
    const id = insertAnswer(new Date(Date.now() - 6 * 3_600_000));
    const prompts: string[] = [];
    const provider = new MockProvider({}, (prompt) => {
      prompts.push(prompt);
      return '<message to="telegram-test">ok</message>';
    });
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal });

    await waitFor(() => ackStatus(id) === 'completed', 10_000).finally(() => controller.abort());
    await loop.catch(() => {});

    // prompts[1], if present, is the loop's wrap-nudge for the mock's unknown destination.
    expect(prompts[0]).toContain('action="question_response" status="late"');
    expect(prompts[0]).toContain('Start it');
    expect(getPendingMessages()).toHaveLength(0);
  });

  it('leaves a fresh answer for the waiting ask_user_question call to claim', async () => {
    insertAnswer(new Date());
    const prompts: string[] = [];
    const provider = new MockProvider({}, (prompt) => {
      prompts.push(prompt);
      return '<message to="telegram-test">ok</message>';
    });
    const controller = new AbortController();
    const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal });

    await new Promise((resolve) => setTimeout(resolve, 2500));
    expect(findQuestionResponse(QUESTION_ID)?.id).toBe(`qr-${QUESTION_ID}`);
    controller.abort();
    await loop.catch(() => {});
    expect(prompts).toHaveLength(0);
  });

  it('pushes a late answer into an active turn as a follow-up', async () => {
    const pushes: string[] = [];
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 'sess-1' };
      insertAnswer(new Date(Date.now() - 3_600_000));
      await waitFor(() => pushes.length > 0, 10_000);
    }

    await processQuery(
      { push: (message) => pushes.push(message), end: () => {}, events: events(), abort: () => {} },
      { platformId: 'telegram:100', channelType: 'telegram', threadId: null, inReplyTo: 'm0' },
      [],
      'claude',
      undefined,
      'prompt',
      undefined,
    );

    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toContain('Start it');
    expect(ackStatus(`qr-${QUESTION_ID}`)).toBe('completed');
  });
});

async function waitFor(condition: () => boolean, timeoutMs: number): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitFor timeout');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
