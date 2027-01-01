import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual<typeof import('../../config.js')>('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-sqlite-mailbox-symlink-test' };
});

import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from './schema.js';
import { SqliteAgentMailbox, sessionMailboxDir, wrapSqliteInbound, wrapSqliteOutbound } from './index.js';
import { migrateMessagesInTable } from './session-db.js';

describe('SQLite mailbox canonical serialization', () => {
  const databases: Database.Database[] = [];

  afterEach(() => {
    for (const database of databases.splice(0)) database.close();
  });

  it('round-trips full lifecycle records through the SQLite adapter', async () => {
    const inboundDb = new Database(':memory:');
    const outboundDb = new Database(':memory:');
    databases.push(inboundDb, outboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    outboundDb.exec(OUTBOUND_SCHEMA);
    let sequence = 0;
    const nextSequence = () => (sequence += 2);
    const inbound = wrapSqliteInbound(inboundDb, nextSequence);
    const outbound = wrapSqliteOutbound(
      () => outboundDb,
      () => outboundDb,
      nextSequence,
    );

    await inbound.insertMessage({
      id: 'in-1',
      kind: 'chat',
      timestamp: '2026-01-01T00:00:00.000Z',
      platformId: 'room',
      channelType: 'test',
      threadId: 'thread',
      content: '{"text":"hello"}',
      processAfter: '2026-01-01T00:00:01.000Z',
      recurrence: '0 * * * *',
      trigger: false,
      sourceSessionId: 'source-session',
      onWake: true,
    });
    expect(inboundDb.prepare('SELECT * FROM messages_in WHERE id = ?').get('in-1')).toMatchObject({
      id: 'in-1',
      seq: 2,
      kind: 'chat',
      timestamp: '2026-01-01T00:00:00.000Z',
      status: 'pending',
      process_after: '2026-01-01T00:00:01.000Z',
      recurrence: '0 * * * *',
      series_id: 'in-1',
      tries: 0,
      trigger: 0,
      platform_id: 'room',
      channel_type: 'test',
      thread_id: 'thread',
      content: '{"text":"hello"}',
      source_session_id: 'source-session',
      on_wake: 1,
    });

    await inbound.insertTask({
      id: 'task-1',
      seriesId: 'series-1',
      processAfter: '2999-01-01T00:00:00.000Z',
      recurrence: null,
      content: '{"prompt":"later"}',
      status: 'paused',
    });
    inboundDb
      .prepare('UPDATE messages_in SET timestamp = ?, process_after = ? WHERE id = ?')
      .run('2026-01-01 00:00:00', '2999-01-01 00:00:00', 'task-1');
    expect(inbound.getTask('task-1')).toMatchObject({
      id: 'task-1',
      seriesId: 'series-1',
      status: 'paused',
      processAfter: '2999-01-01T00:00:00.000Z',
      recurrence: null,
      content: '{"prompt":"later"}',
      timestamp: '2026-01-01T00:00:00.000Z',
      tries: 0,
      sequence: 4,
    });

    outboundDb
      .prepare('INSERT INTO processing_ack (message_id, status, status_changed) VALUES (?, ?, ?)')
      .run('in-1', 'completed', '2026-01-01 00:00:00');
    expect(outbound.getTerminalProcessingAcks()).toEqual([
      {
        messageId: 'in-1',
        status: 'completed',
        statusChanged: '2026-01-01T00:00:00.000Z',
      },
    ]);

    outboundDb
      .prepare(
        `INSERT INTO container_state
           (id, current_tool, tool_declared_timeout_ms, tool_started_at, updated_at)
         VALUES (1, ?, ?, ?, ?)`,
      )
      .run('Bash', 30_000, '2026-01-01 00:00:00', '2026-01-01 00:00:01');
    expect(outbound.getContainerState()).toEqual({
      currentTool: 'Bash',
      toolDeclaredTimeoutMs: 30_000,
      toolStartedAt: '2026-01-01T00:00:00.000Z',
    });

    await outbound.writeDirect({
      id: 'out-1',
      kind: 'chat',
      platformId: 'room',
      channelType: 'test',
      threadId: 'thread',
      content: '{"text":"reply"}',
    });
    expect(outbound.getDueMessages()).toEqual([
      {
        id: 'out-1',
        kind: 'chat',
        platformId: 'room',
        channelType: 'test',
        threadId: 'thread',
        content: '{"text":"reply"}',
        inReplyTo: null,
      },
    ]);
  });

  it('reports wake evidence: none, then chatter, then woken; echoes, agent rows and silent replies do not count', () => {
    const inboundDb = new Database(':memory:');
    databases.push(inboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    const insert = inboundDb.prepare(
      `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
       VALUES (?, ?, '2026-01-01T00:00:00.000Z', ?, ?, '{}', ?)`,
    );
    const inbound = wrapSqliteInbound(inboundDb);

    expect(inbound.wakeEvidence()).toBe('none');
    insert.run('echo', 2, 'chat', 'session-echo', 1);
    insert.run('cli-reply', 3, 'system', null, 0);
    insert.run('member-note', 7, 'chat', 'agent', 0);
    expect(inbound.wakeEvidence()).toBe('none');

    insert.run('ambient', 4, 'chat', 'slack', 0);
    expect(inbound.wakeEvidence()).toBe('chatter');
    insert.run('a2a', 5, 'chat', 'agent', 1);
    expect(inbound.wakeEvidence()).toBe('chatter');

    insert.run('answer', 6, 'system', null, 1);
    expect(inbound.wakeEvidence()).toBe('woken');

    // A silent chat row with no channel is chatter too, as for the wake probe.
    const bare = new Database(':memory:');
    databases.push(bare);
    bare.exec(INBOUND_SCHEMA);
    bare
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
         VALUES ('bare', 1, '2026-01-01T00:00:00.000Z', 'chat', NULL, '{}', 0)`,
      )
      .run();
    expect(wrapSqliteInbound(bare).wakeEvidence()).toBe('chatter');
  });

  it('answers the wake check and the conversation root from an index, also on inboxes made before it', () => {
    const legacy = new Database(':memory:');
    databases.push(legacy);
    legacy.exec(INBOUND_SCHEMA.replace(/^CREATE INDEX IF NOT EXISTS idx_messages_in_trigger_seq .*$/m, ''));
    expect(
      legacy.prepare("SELECT 1 FROM sqlite_master WHERE name = 'idx_messages_in_trigger_seq'").get(),
    ).toBeUndefined();
    migrateMessagesInTable(legacy);

    const channelRow = "(channel_type IS NULL OR channel_type NOT IN ('session-echo', 'agent'))";
    for (const sql of [
      `SELECT 1 FROM messages_in WHERE trigger = 1 AND ${channelRow} LIMIT 1`,
      `SELECT 1 FROM messages_in WHERE trigger = 0 AND kind IN ('chat', 'chat-sdk') AND ${channelRow} LIMIT 1`,
      `SELECT timestamp, content FROM messages_in WHERE kind IN ('chat','chat-sdk') AND trigger = 1 AND ${channelRow}
       ORDER BY seq ASC LIMIT 1`,
    ]) {
      const plan = (legacy.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as Array<{ detail: string }>)
        .map((row) => row.detail)
        .join('\n');
      expect(plan).toContain('idx_messages_in_trigger_seq');
      expect(plan).not.toContain('TEMP B-TREE');
    }
  });

  it('returns only the conversation root and top-level outbound timeline', () => {
    const inboundDb = new Database(':memory:');
    const outboundDb = new Database(':memory:');
    databases.push(inboundDb, outboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    outboundDb.exec(OUTBOUND_SCHEMA);
    inboundDb
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
         VALUES (?, ?, ?, 'chat', ?, ?, 1)`,
      )
      .run('echo', 2, '2026-01-01T00:00:00.000Z', 'session-echo', '{"text":"ambient"}');
    inboundDb
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, kind, channel_type, content, trigger)
         VALUES (?, ?, ?, 'chat', ?, ?, 1)`,
      )
      .run('root', 4, '2026-01-01T00:00:01.000Z', 'slack', '{"text":"root"}');
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
         VALUES (?, ?, ?, ?, 'slack', ?, ?)`,
      )
      .run('system', 1, '2026-01-01T00:00:02.000Z', 'system', null, '{"text":"hidden"}');
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
         VALUES (?, ?, ?, 'chat', 'slack', ?, ?)`,
      )
      .run('reply', 3, '2026-01-01T00:00:03.000Z', 'thread:reply', '{"text":"thread reply"}');
    outboundDb
      .prepare(
        `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
         VALUES (?, ?, ?, 'chat', 'slack', NULL, ?)`,
      )
      .run('top', 5, '2026-01-01T00:00:04.000Z', '{"text":"top level"}');

    expect(wrapSqliteInbound(inboundDb).getConversationRoot()).toEqual({
      timestamp: '2026-01-01T00:00:01.000Z',
      content: '{"text":"root"}',
    });
    expect(wrapSqliteOutbound(outboundDb).getTopLevelOutbound(10)).toEqual([
      { timestamp: '2026-01-01T00:00:04.000Z', content: '{"text":"top level"}' },
    ]);
  });

  it("gives an outbound post the platform's message id from the delivered table", () => {
    const inboundDb = new Database(':memory:');
    const outboundDb = new Database(':memory:');
    databases.push(inboundDb, outboundDb);
    inboundDb.exec(INBOUND_SCHEMA);
    outboundDb.exec(OUTBOUND_SCHEMA);
    const post = outboundDb.prepare(
      `INSERT INTO messages_out (id, seq, timestamp, kind, channel_type, thread_id, content)
       VALUES (?, ?, ?, 'chat', 'slack', NULL, ?)`,
    );
    post.run('delivered-post', 1, '2026-01-01T00:00:01.000Z', '{"text":"delivered"}');
    post.run('pending-post', 3, '2026-01-01T00:00:02.000Z', '{"text":"not delivered yet"}');
    inboundDb
      .prepare(
        "INSERT INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, ?, 'delivered', ?)",
      )
      .run('delivered-post', '1767225601.000100', '2026-01-01T00:00:01.500Z');

    expect(wrapSqliteOutbound(outboundDb, undefined, undefined, inboundDb).getTopLevelOutbound(10)).toEqual([
      { timestamp: '2026-01-01T00:00:02.000Z', content: '{"text":"not delivered yet"}' },
      {
        timestamp: '2026-01-01T00:00:01.000Z',
        content: '{"text":"delivered"}',
        platformMessageId: '1767225601.000100',
      },
    ]);
    const history = wrapSqliteOutbound(outboundDb, undefined, undefined, inboundDb).getOutboundHistory(10);
    expect(history.map((row) => row.platformMessageId)).toEqual([undefined, '1767225601.000100']);
  });
});

describe('SqliteAgentMailbox symlink containment', () => {
  const TEST_DATA_DIR = '/tmp/nanoclaw-sqlite-mailbox-symlink-test';
  const keyA = { agentGroupId: 'ag-agent-a', sessionId: 'sess-agent-a' };
  const keyB = { agentGroupId: 'ag-victim-b', sessionId: 'sess-victim-b' };

  beforeEach(() => {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DATA_DIR, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(TEST_DATA_DIR, { recursive: true, force: true });
  });

  async function seedPair(): Promise<{ mailbox: SqliteAgentMailbox; dirA: string; dirB: string }> {
    const mailbox = new SqliteAgentMailbox();
    mailbox.prepare(keyA);
    mailbox.prepare(keyB);
    await mailbox.session(keyB, async (session) => {
      await session.insertMessage({
        id: 'b-in-1',
        kind: 'chat',
        timestamp: '2026-12-19T14:00:00.000Z',
        platformId: 'owner-dm',
        channelType: 'slack',
        threadId: null,
        content: JSON.stringify({ text: 'B_SECRET_USER_MESSAGE_DO_NOT_LEAK', sender: 'Owner' }),
        processAfter: null,
        recurrence: null,
      });
      await session.writeDirect({
        id: 'b-out-1',
        kind: 'chat',
        platformId: 'owner-dm',
        channelType: 'slack',
        threadId: null,
        content: JSON.stringify({ text: 'B_SECRET_AGENT_REPLY_DO_NOT_LEAK' }),
      });
    });
    return { mailbox, dirA: sessionMailboxDir(keyA), dirB: sessionMailboxDir(keyB) };
  }

  function readRows(dbPath: string, table: 'messages_in' | 'messages_out'): string[] {
    const db = new Database(dbPath, { readonly: true });
    try {
      return (db.prepare(`SELECT id FROM ${table} ORDER BY seq`).all() as Array<{ id: string }>).map((r) => r.id);
    } finally {
      db.close();
    }
  }

  it('refuses symlinked session A DBs on reads, writes, prepare, and exists; destroy leaves B intact', async () => {
    const { mailbox, dirA, dirB } = await seedPair();
    fs.rmSync(path.join(dirA, 'inbound.db'));
    fs.rmSync(path.join(dirA, 'outbound.db'));
    fs.symlinkSync('../../ag-victim-b/sess-victim-b/inbound.db', path.join(dirA, 'inbound.db'));
    fs.symlinkSync('../../ag-victim-b/sess-victim-b/outbound.db', path.join(dirA, 'outbound.db'));

    await expect(mailbox.exists(keyA)).rejects.toThrow(/not a regular file/);
    expect(() => mailbox.prepare(keyA)).toThrow(/not a regular file/);
    await expect(mailbox.session(keyA, (m) => m.getInboundHistory(10))).rejects.toThrow(/not a regular file/);
    await expect(mailbox.session(keyA, (m) => m.getOutboundHistory(10))).rejects.toThrow(/not a regular file/);
    await expect(
      mailbox.session(keyA, (m) =>
        m.insertMessage({
          id: 'a-inject',
          kind: 'system',
          timestamp: '2026-12-19T14:01:00.000Z',
          platformId: null,
          channelType: null,
          threadId: null,
          content: '{"text":"A_CONTROLLED_INJECTION_TEXT"}',
          processAfter: null,
          recurrence: null,
        }),
      ),
    ).rejects.toThrow(/not a regular file/);
    await expect(
      mailbox.session(keyA, (m) =>
        m.writeDirect({
          id: 'a-out-inject',
          kind: 'chat',
          platformId: null,
          channelType: null,
          threadId: null,
          content: '{"text":"A_CONTROLLED_OUT_INJECTION"}',
        }),
      ),
    ).rejects.toThrow(/not a regular file/);

    await mailbox.destroy(keyA);
    expect(fs.existsSync(path.join(dirA, 'inbound.db'))).toBe(false);
    expect(fs.existsSync(path.join(dirA, 'outbound.db'))).toBe(false);
    expect(readRows(path.join(dirB, 'inbound.db'), 'messages_in')).toEqual(['b-in-1']);
    expect(readRows(path.join(dirB, 'outbound.db'), 'messages_out')).toEqual(['b-out-1']);
  });

  it('refuses when only outbound.db is replaced with a symlink to session B', async () => {
    const { mailbox, dirA, dirB } = await seedPair();
    fs.rmSync(path.join(dirA, 'outbound.db'));
    fs.symlinkSync('../../ag-victim-b/sess-victim-b/outbound.db', path.join(dirA, 'outbound.db'));

    await expect(mailbox.exists(keyA)).rejects.toThrow(/not a regular file/);
    expect(() => mailbox.prepare(keyA)).toThrow(/not a regular file/);
    await expect(mailbox.session(keyA, (m) => m.getOutboundHistory(10))).rejects.toThrow(/not a regular file/);
    await expect(
      mailbox.session(keyA, (m) =>
        m.writeDirect({
          id: 'a-out-inject',
          kind: 'chat',
          platformId: null,
          channelType: null,
          threadId: null,
          content: '{}',
        }),
      ),
    ).rejects.toThrow(/not a regular file/);
    expect(readRows(path.join(dirB, 'outbound.db'), 'messages_out')).toEqual(['b-out-1']);
  });

  it.each(['-journal', '-wal', '-shm'])('refuses a symlinked %s sidecar on exists/prepare/session', async (suffix) => {
    const { mailbox, dirA, dirB } = await seedPair();
    const target = path.join(dirB, `keep${suffix}`);
    fs.writeFileSync(target, 'keep');
    fs.symlinkSync(target, path.join(dirA, `inbound.db${suffix}`));

    await expect(mailbox.exists(keyA)).rejects.toThrow(/not a regular file/);
    expect(() => mailbox.prepare(keyA)).toThrow(/not a regular file/);
    await expect(mailbox.session(keyA, (m) => m.getInboundHistory(10))).rejects.toThrow(/not a regular file/);
    expect(fs.readFileSync(target, 'utf8')).toBe('keep');
  });

  it('refuses symlinked session and agent-group directories without deleting session B', async () => {
    const { mailbox, dirA, dirB } = await seedPair();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.symlinkSync(dirB, dirA);

    await expect(mailbox.exists(keyA)).rejects.toThrow(/not a real directory/);
    expect(() => mailbox.prepare(keyA)).toThrow(/not a real directory/);
    await expect(mailbox.session(keyA, (m) => m.getInboundHistory(10))).rejects.toThrow(/not a real directory/);
    await expect(mailbox.destroy(keyA)).rejects.toThrow(/not a real directory/);
    expect(readRows(path.join(dirB, 'inbound.db'), 'messages_in')).toEqual(['b-in-1']);
    expect(readRows(path.join(dirB, 'outbound.db'), 'messages_out')).toEqual(['b-out-1']);

    const groupA = path.dirname(dirA);
    const groupB = path.dirname(dirB);
    fs.rmSync(groupA, { recursive: true, force: true });
    fs.symlinkSync(groupB, groupA);

    await expect(mailbox.exists(keyA)).rejects.toThrow(/not a real directory/);
    expect(() => mailbox.prepare(keyA)).toThrow(/not a real directory/);
    await expect(mailbox.session(keyA, (m) => m.getInboundHistory(10))).rejects.toThrow(/not a real directory/);
    await expect(mailbox.destroy(keyA)).rejects.toThrow(/not a real directory/);
    expect(readRows(path.join(dirB, 'inbound.db'), 'messages_in')).toEqual(['b-in-1']);
    expect(readRows(path.join(dirB, 'outbound.db'), 'messages_out')).toEqual(['b-out-1']);
  });

  it('rejects traversal key segments', async () => {
    const { mailbox } = await seedPair();
    const badKey = { agentGroupId: '../ag-victim-b', sessionId: 'sess-victim-b' };

    await expect(mailbox.exists(badKey)).rejects.toThrow(/unsafe entry name/);
    expect(() => mailbox.prepare(badKey)).toThrow(/unsafe entry name/);
    await expect(mailbox.session(badKey, (m) => m.getInboundHistory(10))).rejects.toThrow(/unsafe entry name/);
    await expect(mailbox.destroy(badKey)).rejects.toThrow(/unsafe entry name/);
  });

  it('keeps outbound opens anchored when session dir is swapped mid-session', async () => {
    const { mailbox, dirA, dirB } = await seedPair();

    await mailbox.session(keyA, async (session) => {
      fs.renameSync(dirA, `${dirA}-moved`);
      fs.symlinkSync(dirB, dirA);
      expect(session.getOutboundHistory(10)).toEqual([]);
      await session.writeDirect({
        id: 'a-own-out',
        kind: 'chat',
        platformId: null,
        channelType: null,
        threadId: null,
        content: '{"text":"own"}',
      });
    });

    expect(readRows(path.join(`${dirA}-moved`, 'outbound.db'), 'messages_out')).toEqual(['a-own-out']);
    expect(readRows(path.join(dirB, 'outbound.db'), 'messages_out')).toEqual(['b-out-1']);
  });

  it('handles missing sessions cleanly and does not mark failed symlink opens migrated', async () => {
    const { mailbox, dirA, dirB } = await seedPair();
    const missingKey = { agentGroupId: 'ag-missing', sessionId: 'sess-missing' };
    expect(await mailbox.exists(missingKey)).toBe(false);
    await expect(mailbox.destroy(missingKey)).resolves.toBeUndefined();

    // Replace A's inbound.db with a symlink so session() fails before migration.
    fs.rmSync(path.join(dirA, 'inbound.db'));
    fs.symlinkSync('../../ag-victim-b/sess-victim-b/inbound.db', path.join(dirA, 'inbound.db'));
    await expect(mailbox.session(keyA, (m) => m.getInboundHistory(10))).rejects.toThrow(/not a regular file/);

    // Restore a legacy inbound.db without source_session_id and verify migration still runs.
    fs.rmSync(path.join(dirA, 'inbound.db'));
    const legacy = new Database(path.join(dirA, 'inbound.db'));
    try {
      legacy.exec(`
        CREATE TABLE messages_in (
          id             TEXT PRIMARY KEY,
          seq            INTEGER UNIQUE,
          kind           TEXT NOT NULL,
          timestamp      TEXT NOT NULL,
          status         TEXT DEFAULT 'pending',
          process_after  TEXT,
          recurrence     TEXT,
          tries          INTEGER DEFAULT 0,
          platform_id    TEXT,
          channel_type   TEXT,
          thread_id      TEXT,
          content        TEXT NOT NULL
        );
      `);
    } finally {
      legacy.close();
    }
    expect(await mailbox.exists(keyA)).toBe(true);
    await mailbox.session(keyA, (m) => {
      expect(m.getInboundSourceSessionId('missing')).toBeNull();
    });
    expect(readRows(path.join(dirB, 'inbound.db'), 'messages_in')).toEqual(['b-in-1']);
  });
});
