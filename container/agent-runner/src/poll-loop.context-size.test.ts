/**
 * The upkeep note through the real poll loop: it follows the answer as a turn
 * of its own, and nothing about that turn reaches the user by accident.
 */
import { afterEach, beforeEach, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { getUndeliveredMessages } from './db/messages-out.js';
import { closeSessionDb, getInboundDb, initTestSessionDb } from './mailbox/sqlite/connection.js';
import { runPollLoop } from './poll-loop.js';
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
  closeSessionDb();
  fs.rmSync(base, { recursive: true, force: true });
});

function insertMessage(id: string, { kind = 'chat', channel = 'slack', platform = 'channel-1' } = {}): void {
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, trigger, platform_id, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'pending', 1, ?, ?, NULL, ?)`,
    )
    .run(id, kind, new Date().toISOString(), platform, channel, JSON.stringify({ sender: 'A', text: id, prompt: id }));
}

async function waitFor(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** One container, one open query; returns what was pushed into it. */
async function run(
  events: (pushes: string[]) => AsyncGenerator<ProviderEvent>,
  memoryBudgetChars?: number,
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
    providerContract: { textDelivery: 'mid-turn-complete', commands: { formatting: 'xml' }, memoryBudgetChars },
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

const sent = (): string[] =>
  getUndeliveredMessages()
    .filter((row) => row.kind === 'chat')
    .map((row) => JSON.parse(row.content).text);

it('sends the note once, after the answer, and keeps loose text from that turn away from the user', async () => {
  insertMessage('one');
  const pushes = await run(async function* (pushes) {
    expect(pushes).toEqual([]);
    yield* answer('<message to="main">The answer</message>');
    // The upkeep turn ends in unwrapped text, then an unrelated turn follows.
    yield* answer('Tidied up, 12,000 down to 3,000.');
    insertMessage('two');
    await waitFor(() => pushes.length === 2);
    yield* answer('<message to="main">Second answer</message>');
  });

  expect(pushes.map((p) => p.includes(NOTE))).toEqual([true, false]);
  expect(sent()).toEqual(['The answer', 'Second answer']);
});

it('still sends what the agent addresses to the user from the upkeep turn', async () => {
  insertMessage('one');
  await run(async function* () {
    yield* answer('<message to="main">The answer</message>');
    yield* answer('<message to="main">May I drop the 2024 notes?</message>');
  });

  expect(sent()).toEqual(['The answer', 'May I drop the 2024 notes?']);
});

it('does not announce a failed upkeep turn', async () => {
  insertMessage('one');
  await run(async function* () {
    yield* answer('<message to="main">The answer</message>');
    yield { type: 'result', text: null, isError: true, error: 'Overloaded' };
  });

  expect(sent()).toEqual(['The answer']);
});

it('treats a message folded into the upkeep turn like any other: a lost answer is asked for again', async () => {
  insertMessage('one');
  const pushes = await run(async function* (pushes) {
    yield* answer('<message to="main">The answer</message>');
    insertMessage('two');
    await waitFor(() => pushes.length === 2);
    yield* answer('Answer to two, without the wrapper', 2);
    yield* answer('<message to="main">Answer to two</message>');
  });

  expect(pushes[2]).toContain('Your response was not delivered');
  expect(sent()).toEqual(['The answer', 'Answer to two']);
});

it.each([
  ['a scheduled task', { kind: 'task' }],
  ['another agent', { channel: 'agent', platform: 'ag-peer' }],
])('leaves a turn started by %s alone', async (_label, from) => {
  insertMessage('one', from);
  const pushes = await run(async function* () {
    yield* answer('<internal>done</internal>');
  });

  expect(pushes.some((p) => p.includes(NOTE))).toBe(false);
});

it('uses the memory budget the provider declares', async () => {
  insertMessage('one');
  const pushes = await run(async function* () {
    yield* answer('<message to="main">The answer</message>');
  }, 32_000);

  expect(pushes).toEqual([]);
});
