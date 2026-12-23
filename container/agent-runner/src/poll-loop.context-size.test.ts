/**
 * The upkeep note through the real poll loop: a turn of its own once the chat is
 * quiet, and nothing about that turn reaches a user by accident.
 */
import { afterEach, beforeEach, expect, it, setSystemTime } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, getOutboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop, UPKEEP_QUIET_MS } from './poll-loop.js';
import type { ProviderRuntimeContract } from './provider-contracts/registry.js';
import type { AgentProvider, ProviderEvent } from './providers/types.js';

const NOTE = 'It is time for you to look after your own memory';

let base: string;

beforeEach(() => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-context-size-loop-'));
  fs.mkdirSync(path.join(base, 'memory'));
  fs.writeFileSync(path.join(base, 'memory', 'index.md'), 'x'.repeat(12_000));
  initTestSessionDb();
  getInboundDb().exec(
    `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
     VALUES ('main', 'Main', 'channel', 'slack', 'channel-1', NULL), ('peer', 'Peer', 'agent', NULL, NULL, 'ag-peer')`,
  );
});

afterEach(() => {
  setSystemTime();
  closeSessionDb();
  fs.rmSync(base, { recursive: true, force: true });
});

function insertMessage(
  id: string,
  { kind = 'chat', channel = 'slack', platform = 'channel-1', thread = null as string | null } = {},
): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'pending', 1, ?, ?, ?, ?)`,
    )
    .run(
      id,
      kind,
      new Date().toISOString(),
      platform,
      channel,
      thread,
      JSON.stringify({ sender: 'A', text: id, prompt: id }),
    );
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = performance.now() + 4_000;
  while (!check()) {
    if (performance.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Let the chat sit for the quiet period, then give the loop time to poll. */
async function goQuiet(): Promise<void> {
  setSystemTime(new Date(Date.now() + UPKEEP_QUIET_MS));
  await new Promise((resolve) => setTimeout(resolve, 1_200));
}

/** One container, one open query; returns what was pushed into it. */
async function run(
  events: (pushes: string[]) => AsyncGenerator<ProviderEvent>,
  contract: Partial<ProviderRuntimeContract> = {},
): Promise<string[]> {
  const controller = new AbortController();
  const pushes: string[] = [];
  const provider: AgentProvider = {
    registerMemorySessionHook: () => {},
    isSessionInvalid: () => false,
    query: () => ({
      events: (async function* () {
        yield { type: 'init' as const, continuation: 'session-1' };
        yield* events(pushes);
        controller.abort();
      })(),
      push: (prompt) => void pushes.push(prompt),
      end: () => {},
      abort: () => {},
    }),
  };
  await runPollLoop({
    provider,
    providerContract: { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' }, ...contract },
    providerName: 'mock',
    cwd: base,
    signal: controller.signal,
  });
  return pushes;
}

function* answer(text: string, answeredInputs?: number): Generator<ProviderEvent> {
  yield { type: 'text', text };
  yield { type: 'result', text, answeredInputs };
}

const sent = (): Array<[string, string | null]> =>
  getUndeliveredMessages()
    .filter((row) => row.kind === 'chat')
    .map((row) => [JSON.parse(row.content).text, row.thread_id]);

const isDone = (id: string): boolean =>
  (getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as { status: string })
    .status === 'completed';

it('waits for a quiet chat, sends the note once, and keeps loose text from that turn away from the user', async () => {
  insertMessage('one');
  const pushes = await run(async function* (pushes) {
    yield* answer('<message to="main">The answer</message>');
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(pushes).toEqual([]);

    await goQuiet();
    expect(pushes).toHaveLength(1);
    yield* answer('Tidied up, 12,000 down to 3,000.');
    await goQuiet();
    insertMessage('two');
    await waitFor(() => pushes.length === 2);
    yield* answer('<message to="main">Second answer</message>');
  });

  expect(pushes.map((p) => p.includes(NOTE))).toEqual([true, false]);
  expect(sent().map(([text]) => text)).toEqual(['The answer', 'Second answer']);
});

it('still sends what the agent addresses to the user, and does not announce a failed upkeep turn', async () => {
  insertMessage('one');
  await run(async function* () {
    yield* answer('<message to="main">The answer</message>');
    await goQuiet();
    yield { type: 'text', text: '<message to="main">May I drop the 2024 notes?</message>' };
    yield { type: 'result', text: null, isError: true, error: 'Overloaded' };
  });

  expect(sent().map(([text]) => text)).toEqual(['The answer', 'May I drop the 2024 notes?']);
});

it('answers a message folded into the upkeep turn in its own thread, and asks again for a lost answer', async () => {
  insertMessage('one', { thread: 'thread-a' });
  const pushes = await run(async function* (pushes) {
    yield* answer('<message to="main">The answer</message>');
    await goQuiet();
    insertMessage('two', { thread: 'thread-b' });
    await waitFor(() => pushes.length === 2);
    expect(isDone('two')).toBe(false);
    yield* answer('Answer to two, without the wrapper', 2);
    expect(isDone('two')).toBe(true);
    yield* answer('<message to="main">Answer to two</message>');
  });

  expect(pushes[2]).toContain('Your response was not delivered');
  expect(sent()).toEqual([
    ['The answer', 'thread-a'],
    ['Answer to two', 'thread-b'],
  ]);
});

it('keeps threads apart when the provider answers a waiting message after the upkeep turn', async () => {
  insertMessage('one', { thread: 'thread-a' });
  await run(
    async function* (pushes) {
      yield { type: 'result', text: '<message to="main">The answer</message>' };
      await goQuiet();
      insertMessage('two', { thread: 'thread-b' });
      await waitFor(() => pushes.length === 2);
      yield { type: 'result', text: '<message to="main">May I drop the 2024 notes?</message>' };
      yield { type: 'result', text: '<message to="main">Answer to two</message>' };
    },
    { textDelivery: 'result' },
  );

  expect(sent()).toEqual([
    ['The answer', 'thread-a'],
    ['May I drop the 2024 notes?', 'thread-a'],
    ['Answer to two', 'thread-b'],
  ]);
});

it.each([
  ['a scheduled task', { kind: 'task' }],
  ['another agent', { channel: 'agent', platform: 'ag-peer' }],
])('leaves a turn started by %s alone', async (_label, from) => {
  insertMessage('one', from);
  const pushes = await run(async function* () {
    yield* answer('<internal>done</internal>');
    await goQuiet();
  });

  expect(pushes.some((p) => p.includes(NOTE))).toBe(false);
});

it('uses the memory budget the provider declares', async () => {
  insertMessage('one');
  const pushes = await run(
    async function* () {
      yield* answer('<message to="main">The answer</message>');
      await goQuiet();
    },
    { memoryBudgetChars: 32_000 },
  );

  expect(pushes).toEqual([]);
});
