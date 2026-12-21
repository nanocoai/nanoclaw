/** When processQuery acks a follow-up pushed into an open query. */
import { afterEach, beforeEach, expect, it } from 'bun:test';

import { writeMessageOut } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { processQuery } from './poll-loop.js';
import type { ProviderEvent } from './providers/types.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

const ROUTING = { platformId: 'chan-1', channelType: 'discord', threadId: null, inReplyTo: 'm1' };

function insertChat(id: string, text: string): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, trigger, content)
       VALUES (?, 'chat', datetime('now'), 'pending', 1, ?)`,
    )
    .run(id, JSON.stringify({ sender: 'A', text }));
}

/** m1's turn replies, so its empty result ends the turn and leaves the query idle. */
function replyToM1(): void {
  writeMessageOut({
    id: 'reply-m1',
    kind: 'chat',
    platform_id: 'chan-1',
    channel_type: 'discord',
    thread_id: null,
    content: JSON.stringify({ text: 'done' }),
  });
}

function ackStatus(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    { status: string } | undefined;
  return row?.status;
}

async function waitFor(check: () => boolean, ms = 5000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function controlledQuery() {
  const pushes: string[] = [];
  const queue: ProviderEvent[] = [];
  let ended = false;
  let wake: (() => void) | undefined;
  const emit = (event: ProviderEvent | 'end') => {
    if (event === 'end') ended = true;
    else queue.push(event);
    wake?.();
  };
  async function* events(): AsyncGenerator<ProviderEvent> {
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (ended) return;
      await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  return {
    pushes,
    emit,
    query: { push: (m: string) => void pushes.push(m), end: () => {}, events: events(), abort: () => {} },
  };
}

it('keeps an idle-time follow-up processing until its turn produces a result', async () => {
  const { query, emit, pushes } = controlledQuery();
  const run = processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);

  emit({ type: 'init', continuation: 'sess-1' });
  replyToM1();
  emit({ type: 'result', text: '' });
  // Query parked between turns; a new message arrives.
  insertChat('m2', 'are you there?');
  await waitFor(() => pushes.length === 1);

  // Claimed, but not answered yet: a container death here must leave it retryable.
  expect(ackStatus('m2')).toBe('processing');

  emit({ type: 'result', text: '' });
  await waitFor(() => ackStatus('m2') === 'completed');

  emit('end');
  await run;
});

it('acks a follow-up pushed during a running turn at push time', async () => {
  const { query, emit, pushes } = controlledQuery();
  const run = processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);

  emit({ type: 'init', continuation: 'sess-1' });
  // A provider may fold m2 into m1's running turn and emit one result for both.
  insertChat('m2', 'one more thing');
  await waitFor(() => pushes.length === 1);
  await waitFor(() => ackStatus('m2') === 'completed');

  emit({ type: 'result', text: '' });
  await waitFor(() => ackStatus('m1') === 'completed');
  emit('end');
  await run;
  expect(ackStatus('m2')).toBe('completed');
});

it('acks a follow-up that arrives during a no-answer nudge retry at push time', async () => {
  const { query, emit, pushes } = controlledQuery();
  const run = processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);

  emit({ type: 'init', continuation: 'sess-1' });
  // m1's turn ends with no answer, so the nudge retry is the running turn.
  emit({ type: 'result', text: '' });
  await waitFor(() => pushes.length === 1);
  expect(pushes[0]).toContain('ended without a reply');

  insertChat('m2', 'one more thing');
  await waitFor(() => pushes.length === 2);
  expect(pushes[1]).toContain('one more thing');
  await waitFor(() => ackStatus('m2') === 'completed');

  emit('end');
  await run;
});

it('acks a pushed follow-up completed when the stream ends before its result', async () => {
  const { query, emit, pushes } = controlledQuery();
  const run = processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);

  emit({ type: 'init', continuation: 'sess-1' });
  replyToM1();
  emit({ type: 'result', text: '' });
  insertChat('m2', 'late');
  await waitFor(() => pushes.length === 1);

  emit('end');
  await run;
  expect(ackStatus('m2')).toBe('completed');
});

it('acks an idle-time follow-up completed when its turn throws', async () => {
  const pushes: string[] = [];
  let fail: ((err: Error) => void) | undefined;
  let step = 0;
  async function* events(): AsyncGenerator<ProviderEvent> {
    yield { type: 'init', continuation: 'sess-1' };
    replyToM1();
    yield { type: 'result', text: '' };
    step = 1;
    await new Promise<void>((_, reject) => (fail = reject));
  }
  const query = { push: (m: string) => void pushes.push(m), end: () => {}, events: events(), abort: () => {} };
  const run = processQuery(query, ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined);
  const settled = run.then(
    () => 'resolved',
    () => 'rejected',
  );

  await waitFor(() => step === 1 && ackStatus('m1') === 'completed');
  insertChat('m2', 'are you there?');
  await waitFor(() => pushes.length === 1);
  expect(ackStatus('m2')).toBe('processing');

  fail!(new Error('stream broke'));
  await settled;
  expect(ackStatus('m2')).toBe('completed');
});
