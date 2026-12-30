/**
 * Accumulated context rows (trigger=0) never wake a turn on their own. When the
 * pre-task scripts skip every row that woke the runner, the context beside them
 * stays pending and rides along with the next message that does wake a turn.
 */
import { describe, it, expect, beforeEach, afterEach } from 'bun:test';
import { initTestSessionDb, closeSessionDb, getInboundDb, getOutboundDb } from './mailbox/sqlite/connection.js';
import { MockProvider } from './providers/mock.js';
import { runPollLoop } from './poll-loop.js';
import type { AgentQuery, QueryInput } from './providers/types.js';

beforeEach(() => {
  initTestSessionDb();
});
afterEach(() => closeSessionDb());

// Host-written rows carry even seq numbers in arrival order.
let seq = 0;
function insertRow(id: string, kind: 'chat' | 'task', trigger: 0 | 1, content: Record<string, unknown>) {
  seq += 2;
  getInboundDb()
    .prepare(
      `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, trigger, content)
       VALUES (?, ?, ?, datetime('now'), 'pending', 'D123', 'slack', ?, ?)`,
    )
    .run(id, seq, kind, trigger, JSON.stringify(content));
}
const insertChat = (id: string, trigger: 0 | 1) => insertRow(id, 'chat', trigger, { sender: 'A', text: `ask:${id}` });
const insertTask = (id: string, wakeAgent: boolean) =>
  insertRow(id, 'task', 1, { prompt: `ask:${id}`, script: `echo '{"wakeAgent": ${wakeAgent}}'` });

function ackStatus(id: string): string | undefined {
  const row = getOutboundDb().prepare('SELECT status FROM processing_ack WHERE message_id = ?').get(id) as
    { status: string } | undefined;
  return row?.status;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond: () => boolean, ms = 5000) {
  const t = Date.now();
  while (!cond()) {
    if (Date.now() - t > ms) throw new Error('waitFor timeout');
    await sleep(25);
  }
}

const labels = (prompt: string) => [...prompt.matchAll(/ask:(\w+)/g)].map((m) => m[1]);

/** Records every prompt the provider gets, opening and pushed alike. */
class RecordingProvider extends MockProvider {
  prompts: string[][] = [];
  constructor() {
    super({}, () => '<internal>ok</internal>');
  }
  query(input: QueryInput): AgentQuery {
    this.prompts.push(labels(input.prompt));
    const query = super.query(input);
    const push = query.push.bind(query);
    query.push = (message: string) => {
      if (labels(message).length > 0) this.prompts.push(labels(message));
      push(message);
    };
    return query;
  }
}

async function withLoop(provider: RecordingProvider, run: () => Promise<void>) {
  const controller = new AbortController();
  const loop = runPollLoop({ provider, providerName: 'mock', cwd: '/tmp', signal: controller.signal });
  try {
    await run();
  } finally {
    controller.abort();
    await loop.catch(() => {});
  }
}

describe('context beside a task its script skipped', () => {
  it('starts no turn, and rides along with the next message', async () => {
    const provider = new RecordingProvider();
    insertChat('ctx', 0);
    insertTask('task', false);
    await withLoop(provider, async () => {
      await waitFor(() => ackStatus('task') !== undefined && ackStatus('task') !== 'processing');
      await sleep(1200);
      expect(provider.prompts).toEqual([]);
      expect(ackStatus('ctx')).toBeUndefined();

      insertChat('q', 1);
      await waitFor(() => provider.prompts.length === 1);
    });
    expect(provider.prompts).toEqual([['ctx', 'q']]);
  });

  it('is not pushed into an open query, and rides along with the next message', async () => {
    const provider = new RecordingProvider();
    insertChat('first', 1);
    await withLoop(provider, async () => {
      await waitFor(() => provider.prompts.length === 1);
      insertChat('ctx', 0);
      insertTask('task', false);
      await waitFor(() => ackStatus('task') !== undefined && ackStatus('task') !== 'processing');
      await sleep(1200);
      expect(provider.prompts).toEqual([['first']]);
      expect(ackStatus('ctx')).toBeUndefined();

      insertChat('q', 1);
      await waitFor(() => provider.prompts.length === 2);
    });
    expect(provider.prompts).toEqual([['first'], ['ctx', 'q']]);
  });
});

it('context beside a task its script lets through goes to the agent with it', async () => {
  const provider = new RecordingProvider();
  insertChat('ctx', 0);
  insertTask('task', true);
  await withLoop(provider, async () => {
    await waitFor(() => ackStatus('ctx') === 'completed' && ackStatus('task') === 'completed');
  });
  expect(provider.prompts).toEqual([['ctx', 'task']]);
});
