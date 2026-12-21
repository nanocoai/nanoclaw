import { describe, it, expect, beforeEach, afterEach } from 'bun:test';

import { initTestSessionDb, closeSessionDb, getInboundDb } from './mailbox/sqlite/connection.js';
import { getUndeliveredMessages, writeMessageOut } from './db/messages-out.js';
import { processQuery } from './poll-loop.js';
import type { AgentQuery, ProviderEvent } from './providers/types.js';

beforeEach(() => {
  initTestSessionDb();
});

afterEach(() => {
  closeSessionDb();
});

// A turn whose last message on a thread was a mid-turn (interim) send_message
// gets an end_turn row there, so a channel that streams turns ends the turn
// with that message as the reply instead of leaving it as progress.

const ROUTING = {
  platformId: 'linear:ATM',
  channelType: 'linear',
  threadId: 'linear:issue:s1',
  inReplyTo: 'm1',
  taskRun: false,
};

function seedDest(): void {
  getInboundDb()
    .prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES ('atm', 'atm', 'channel', 'linear', 'linear:ATM', NULL)`,
    )
    .run();
}

async function send(content: object, channelType = 'linear', platformId = 'linear:ATM'): Promise<void> {
  await writeMessageOut({
    id: `out-${Math.random()}`,
    kind: 'chat',
    platform_id: platformId,
    channel_type: channelType,
    thread_id: 'linear:issue:s1',
    content: JSON.stringify(content),
  });
}

function query(events: AsyncGenerator<ProviderEvent>): AgentQuery {
  return { push: () => {}, end: () => {}, events, abort: () => {} };
}

const endTurns = () => getUndeliveredMessages().filter((m) => JSON.parse(m.content).operation === 'end_turn');

describe('end of turn', () => {
  it('ends the turn on a thread whose last message was interim', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      await send({ text: 'The demo is live', interim: true });
      await send({ operation: 'reaction', messageId: 'x', emoji: 'eyes' });
      yield { type: 'result', text: '<internal>done</internal>' };
    }
    await processQuery(query(events()), ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);
    const rows = endTurns();
    expect(rows).toHaveLength(1);
    expect(rows[0].channel_type).toBe('linear');
    expect(rows[0].platform_id).toBe('linear:ATM');
    expect(rows[0].thread_id).toBe('linear:issue:s1');
  });

  it('ends a turn with no final text at all', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      await send({ text: 'On it', interim: true });
      yield { type: 'result', text: '' };
    }
    await processQuery(query(events()), ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);
    expect(endTurns()).toHaveLength(1);
  });

  it('sends nothing when a reply followed the interim message', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      await send({ text: 'checking', interim: true });
      yield { type: 'text', text: '<message to="atm">The answer.</message>' };
      yield { type: 'result', text: '<message to="atm">The answer.</message>' };
    }
    await processQuery(query(events()), ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);
    expect(endTurns()).toHaveLength(0);
  });

  it('sends nothing when a file followed the interim message', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      await send({ text: 'screenshot:', interim: true });
      await send({ text: '', files: ['shot.png'] });
      yield { type: 'result', text: '<internal>done</internal>' };
    }
    await processQuery(query(events()), ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);
    expect(endTurns()).toHaveLength(0);
  });

  it('never ends a turn on an agent destination', async () => {
    seedDest();
    async function* events(): AsyncGenerator<ProviderEvent> {
      yield { type: 'init', continuation: 's1' };
      await send({ text: 'do this', interim: true }, 'agent', 'ag-2');
      yield { type: 'result', text: '<internal>done</internal>' };
    }
    await processQuery(query(events()), ROUTING, ['m1'], 'claude', undefined, 'prompt', undefined, true);
    expect(endTurns()).toHaveLength(0);
  });
});
