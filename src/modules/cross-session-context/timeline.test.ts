/**
 * Conversation timeline (timeline.ts) on a real central DB: what is recorded
 * (the rows the mailbox's conversation root and top-level outbound gave), how
 * the backfill reads it, and what clears it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getDb } from '../../db/connection.js';
import { closeDb, createAgentGroup, createMessagingGroup, initTestDb, runMigrations } from '../../db/index.js';
import { createSession, deleteSession, getSession } from '../../db/sessions.js';
import type { Session } from '../../types.js';
import { ECHO_MAX_AGE_MS } from './config.js';
import {
  readConversationTimeline,
  recordConversationRoot,
  recordExistingSessionRoot,
  recordTopLevelPost,
  TIMELINE_TEXT_MAX_CHARS,
} from './timeline.js';

/** Each session's conversation root, or the error its mailbox gives. */
const mailbox = vi.hoisted(() => ({
  roots: new Map<string, { content: string; timestamp: string } | Error>(),
  opened: [] as string[],
  /** Set: each read waits for it before it answers. */
  hold: undefined as Promise<void> | undefined,
}));
vi.mock('../../session-manager.js', () => ({
  withExistingMailboxSession: async (_g: string, sessionId: string, action: (m: unknown) => unknown) => {
    mailbox.opened.push(sessionId);
    await mailbox.hold;
    const root = mailbox.roots.get(sessionId);
    if (root instanceof Error) throw root;
    return action({ getConversationRoot: () => root });
  },
}));

const NOW = Date.parse('2026-11-20T18:00:00.000Z');
const at = (minutesAgo: number) => new Date(NOW - minutesAgo * 60_000).toISOString();
const LONG_AGO = new Date(NOW - 10 * ECHO_MAX_AGE_MS).toISOString();

function session(id: string, mg: string | null = 'mg-dm'): Session {
  return {
    id,
    agent_group_id: 'ag-1',
    messaging_group_id: mg,
    thread_id: `slack:D1:${id}`,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: at(100),
  };
}

/** The session, with its row in the central DB: nothing is recorded for a session that is gone. */
async function stored(s: Session): Promise<Session> {
  if (!(await getSession(s.id))) await createSession(s);
  return s;
}

const chat = (text: string, extra: Record<string, string> = {}) =>
  JSON.stringify({ text, sender: 'Alex', senderId: 'U1', ...extra });
const root = async (s: Session, content: string, minutesAgo = 10, kind = 'chat-sdk', channelType = 'slack') =>
  recordConversationRoot(await stored(s), { kind, channelType, content, timestamp: at(minutesAgo) });
const post = async (
  s: Session,
  id: string,
  text: string,
  threadId: string | null = null,
  kind = 'chat',
  minutesAgo = 5,
  to = { channelType: 'slack', platformId: 'slack:D1' },
) =>
  recordTopLevelPost(
    await stored(s),
    'Pete',
    { id, kind, ...to, threadId, content: JSON.stringify({ text }) },
    `pm-${id}`,
    at(minutesAgo),
  );
const read = (ids: string[], since = LONG_AGO, limit = 12) =>
  readConversationTimeline('ag-1', 'mg-dm', ids, since, limit);

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  mailbox.roots.clear();
  mailbox.opened.length = 0;
  mailbox.hold = undefined;
  await runMigrations(await initTestDb());
  await createAgentGroup({ id: 'ag-1', name: 'Pete', folder: 'pete', agent_provider: null, created_at: at(100) });
  for (const [id, platformId] of [
    ['mg-dm', 'slack:D1'],
    ['mg-other', 'slack:C2'],
  ]) {
    await createMessagingGroup({
      id,
      channel_type: 'slack',
      platform_id: platformId,
      name: id,
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: at(100),
    });
  }
});

afterEach(async () => {
  await closeDb();
  vi.useRealTimers();
});

describe('recording', () => {
  it("records a session's root user message with its sender and platform id", async () => {
    const a = session('a');
    await root(a, chat('can you look at the deck?', { id: 'P0' }));
    expect(await read(['a'])).toEqual([
      {
        sessionId: 'a',
        timestamp: at(10),
        sender: 'Alex',
        senderId: 'U1',
        text: 'can you look at the deck?',
        self: false,
        platformMessageId: 'P0',
      },
    ]);
  });

  it('records no Host-injected instruction, no non-chat row, no echo or agent row, no empty text', async () => {
    const a = session('a');
    await root(a, JSON.stringify({ text: 'Introduce yourself', sender: 'system', senderId: 'system' }));
    await root(a, chat('System instruction: run /welcome'));
    await root(a, chat('a task'), 10, 'task');
    await root(a, chat('an echo'), 10, 'chat', 'session-echo');
    await root(a, chat('from an agent'), 10, 'chat', 'agent');
    await root(a, JSON.stringify({ sender: 'Alex' }));
    await root(session('no-chat', null), chat('no conversation'));
    expect(await read(['a', 'no-chat'])).toEqual([]);
  });

  it('records a top-level agent post (no thread, or a thread id naming only the chat), not a thread reply', async () => {
    const a = session('a');
    await post(a, 'o1', 'Welcome! Want a tour?');
    await post(a, 'o2', 'a DM top level', 'slack:D1:');
    await post(a, 'o3', 'inside a thread', 'slack:D1:100.1');
    await post(a, 'o4', 'a system row', null, 'system');
    await post(a, 'o5', 'a task log', null, 'task_log');
    const rows = await read(['a']);
    expect(rows.map((r) => [r.text, r.self, r.sender, r.platformMessageId])).toEqual([
      ['Welcome! Want a tour?', true, 'Pete', 'pm-o1'],
      ['a DM top level', true, 'Pete', 'pm-o2'],
    ]);
  });

  it('records only posts to the chat of the session, not those it sends to another chat', async () => {
    const a = session('a');
    await post(a, 'o1', 'for this chat');
    await post(a, 'o2', 'for another chat', null, 'chat', 4, { channelType: 'slack', platformId: 'slack:C2' });
    await post(a, 'o3', 'same id, another platform', null, 'chat', 3, { channelType: 'teams', platformId: 'slack:D1' });
    expect((await read(['a'])).map((r) => r.text)).toEqual(['for this chat']);
  });

  it('keeps one row per message when it is recorded again (a redelivery)', async () => {
    const a = session('a');
    await post(a, 'o1', 'once');
    await post(a, 'o1', 'once');
    await root(a, chat('first'));
    await root(a, chat('first'));
    expect(await read(['a'])).toHaveLength(2);
  });

  it('keeps at most the longest text the backfill writes', async () => {
    await post(session('a'), 'o1', 'x'.repeat(TIMELINE_TEXT_MAX_CHARS + 50));
    expect((await read(['a']))[0]!.text).toHaveLength(TIMELINE_TEXT_MAX_CHARS);
  });

  it("drops a conversation's rows past the horizon when it records its next row", async () => {
    const a = session('a');
    await root(a, chat('old'), ECHO_MAX_AGE_MS / 60_000 + 60);
    await post(a, 'o1', 'new', null, 'chat', 1);
    const all = await getDb().all<{ text: string }>('SELECT text FROM conversation_timeline');
    expect(all.map((r) => r.text)).toEqual(['new']);
  });

  it("keeps a conversation's rows when a row dated past the horizon ahead is recorded", async () => {
    const a = session('a');
    await post(a, 'o1', 'a minute ago', null, 'chat', 1);
    await root(a, chat('from a wrong clock'), -(ECHO_MAX_AGE_MS / 60_000 + 24 * 60));
    const all = await getDb().all<{ text: string }>('SELECT text FROM conversation_timeline ORDER BY timestamp');
    expect(all.map((r) => r.text)).toEqual(['a minute ago', 'from a wrong clock']);
  });
});

describe('the root of a session that already existed', () => {
  it('is the message its mailbox says woke it first', async () => {
    mailbox.roots.set('a', { content: chat('the first mention'), timestamp: at(10) });
    await recordExistingSessionRoot(await stored(session('a')));
    expect((await read(['a'])).map((r) => [r.text, r.sender, r.self])).toEqual([['the first mention', 'Alex', false]]);
  });

  it('is read from the mailbox only while none is recorded', async () => {
    mailbox.roots.set('a', { content: chat('the first mention'), timestamp: at(10) });
    await recordExistingSessionRoot(await stored(session('a')));
    await recordExistingSessionRoot(await stored(session('a')));
    expect(mailbox.opened).toEqual(['a']);
  });

  // A session whose root cannot be recorded is remembered for the life of the process, so each test uses its own.
  it.each([
    ['past the horizon', 'expired', chat('days ago'), ECHO_MAX_AGE_MS / 60_000 + 60],
    ['without text', 'textless', chat(''), 10],
    ['injected by the Host', 'injected', chat('System instruction: run /welcome'), 10],
  ])('is not recorded when it is %s, and the mailbox is read for it only once', async (_case, id, content, age) => {
    mailbox.roots.set(id, { content, timestamp: at(age) });
    await recordExistingSessionRoot(await stored(session(id)));
    await recordExistingSessionRoot(await stored(session(id)));
    expect(await getDb().all('SELECT id FROM conversation_timeline')).toEqual([]);
    expect(mailbox.opened).toEqual([id]);
  });

  it('is read once more when its recorded row has expired, then left alone', async () => {
    const s = await stored(session('outlived'));
    mailbox.roots.set(s.id, { content: chat('the first mention'), timestamp: at(10) });
    await recordExistingSessionRoot(s);
    vi.setSystemTime(NOW + ECHO_MAX_AGE_MS);
    await root(session('newer'), chat('a new thread'), -ECHO_MAX_AGE_MS / 60_000);
    await recordExistingSessionRoot(s);
    await recordExistingSessionRoot(s);
    expect(mailbox.opened).toEqual([s.id, s.id]);
    expect((await read([s.id, 'newer'])).map((r) => r.text)).toEqual(['a new thread']);
  });

  it('is recorded at the next wake after a mailbox read failed', async () => {
    const a = await stored(session('a'));
    mailbox.roots.set('a', new Error('mailbox unavailable'));
    await recordExistingSessionRoot(a);
    mailbox.roots.set('a', { content: chat('the first mention'), timestamp: at(10) });
    await recordExistingSessionRoot(a);
    expect((await read(['a'])).map((r) => r.text)).toEqual(['the first mention']);
  });
});

describe('reading', () => {
  it('gives the newest rows of the sessions asked for, newer than the floor, oldest first', async () => {
    const [a, b, c] = [session('a'), session('b'), session('c')];
    await root(a, chat('a root'), 30);
    await post(a, 'a1', 'a post', null, 'chat', 20);
    await root(b, chat('b root'), 25);
    await post(b, 'b1', 'b post', null, 'chat', 3);
    await root(c, chat('c root (not a source)'), 2);
    await root(session('other', 'mg-other'), chat('another conversation'), 1);

    expect((await read(['a', 'b'])).map((r) => r.text)).toEqual(['a root', 'b root', 'a post', 'b post']);
    expect((await read(['a', 'b'], at(22))).map((r) => r.text)).toEqual(['a post', 'b post']);
    expect((await read(['a', 'b'], LONG_AGO, 2)).map((r) => r.text)).toEqual(['a post', 'b post']);
    expect(await read([])).toEqual([]);
  });

  it('breaks a tie at the limit by row id, whatever the order the rows were written in', async () => {
    const a = session('a');
    await post(a, 'o2', 'second by id', null, 'chat', 5);
    await post(a, 'o1', 'first by id', null, 'chat', 5);
    expect((await read(['a'], LONG_AGO, 1)).map((r) => r.text)).toEqual(['second by id']);
  });
});

describe('clearing', () => {
  const rows = () => getDb().all('SELECT 1 FROM conversation_timeline');

  it("deletes a session's rows with the session", async () => {
    await root(session('a'), chat('gone with it'));
    expect(await rows()).toHaveLength(1);
    await deleteSession('a');
    expect(await rows()).toEqual([]);
  });

  it('records nothing for a session deleted while its mailbox was read for the root', async () => {
    const a = await stored(session('a'));
    mailbox.roots.set('a', { content: chat('the first mention'), timestamp: at(10) });
    let release!: () => void;
    mailbox.hold = new Promise((resolve) => (release = resolve));
    const recording = recordExistingSessionRoot(a);
    await vi.waitFor(() => expect(mailbox.opened).toEqual(['a']));
    await deleteSession('a');
    release();
    await recording;
    expect(await rows()).toEqual([]);
  });

  it('records nothing once the session is gone or no longer has the chat', async () => {
    const message = { kind: 'chat', channelType: 'slack', content: chat('too late'), timestamp: at(1) };
    const outbound = { id: 'o1', kind: 'chat', channelType: 'slack', platformId: 'slack:D1', threadId: null };
    const gone = await stored(session('gone'));
    await deleteSession('gone');
    const unbound = await stored(session('unbound'));
    await getDb().run('UPDATE sessions SET messaging_group_id = NULL WHERE id = ?', 'unbound');
    for (const s of [gone, unbound]) {
      await recordConversationRoot(s, message);
      await recordTopLevelPost(s, 'Pete', { ...outbound, content: chat('too late') }, null);
    }
    expect(await rows()).toEqual([]);
  });

  it("deletes a session's rows wherever the session is deleted, and refuses a row for a missing one", async () => {
    const a = await stored(session('a'));
    const message = { id: 'o1', kind: 'chat', channelType: 'slack', platformId: 'slack:D1', threadId: null };
    await recordTopLevelPost(a, 'Pete', { ...message, content: chat('posted') }, null);
    expect(await rows()).toHaveLength(1);
    await getDb().run("DELETE FROM sessions WHERE id = 'a'");
    expect(await rows()).toEqual([]);
    await expect(
      getDb().run(
        `INSERT INTO conversation_timeline (id, agent_group_id, messaging_group_id, session_id, timestamp, sender, sender_id, text, self)
         VALUES ('late', 'ag-1', 'mg-dm', 'a', ?, 'Pete', 'ag-1', 'late', 1)`,
        at(1),
      ),
    ).rejects.toThrow(/foreign key/i);
  });
});
