/**
 * Tests for core per-session messages_in schema maintenance.
 *
 * Task-specific DB tests (insertTask, cancel/pause/resume, updateTask,
 * insertRecurrence) live beside the SQLite task implementation.
 */
import { execFileSync } from 'child_process';
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, it, expect, afterEach } from 'vitest';

import { AnchoredDir } from '../../anchored-dir.js';
import {
  ensureSchema,
  ensureSchemaInDir,
  getInboundSourceSessionId,
  migrateMessagesInTable,
  openInboundDb,
  openInboundDbInDir,
  openOutboundDb,
  openOutboundDbInDir,
  openOutboundDbRw,
  openOutboundDbRwInDir,
  syncProcessingAcks,
} from './session-db.js';

const TEST_DIR = '/tmp/nanoclaw-session-db-test';
const DB_PATH = path.join(TEST_DIR, 'inbound.db');

afterEach(() => {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('migrateMessagesInTable', () => {
  it('backfills series_id = id on legacy rows and is idempotent', () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    // Build a legacy inbound.db WITHOUT series_id to simulate a pre-fix install.
    const db = new Database(DB_PATH);
    db.exec(`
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
    db.prepare(
      "INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'task', datetime('now'), 'pending', '{}')",
    ).run('legacy-1', 2);

    migrateMessagesInTable(db);
    migrateMessagesInTable(db); // idempotent

    const row = db.prepare('SELECT series_id FROM messages_in WHERE id = ?').get('legacy-1') as {
      series_id: string;
    };
    expect(row.series_id).toBe('legacy-1');
    db.close();
  });

  it('adds source_session_id on a legacy DB, leaves existing rows NULL, is idempotent', () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const db = new Database(DB_PATH);
    db.exec(`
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
    db.prepare(
      "INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES (?, ?, 'chat', datetime('now'), 'pending', '{}')",
    ).run('legacy-2', 2);

    migrateMessagesInTable(db);
    migrateMessagesInTable(db); // idempotent

    const cols = (db.prepare("PRAGMA table_info('messages_in')").all() as Array<{ name: string }>).map((c) => c.name);
    expect(cols).toContain('source_session_id');
    expect(cols).toContain('received_at');

    expect(getInboundSourceSessionId(db, 'legacy-2')).toBeNull();
    expect(getInboundSourceSessionId(db, 'does-not-exist')).toBeNull();
    db.close();
  });
});

describe('syncProcessingAcks — script-skip counter', () => {
  function freshPair() {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    ensureSchema(DB_PATH, 'inbound');
    const outPath = path.join(TEST_DIR, 'outbound.db');
    ensureSchema(outPath, 'outbound');
    return { inDb: new Database(DB_PATH), outDb: new Database(outPath) };
  }

  function seedTask(inDb: InstanceType<typeof Database>, id: string, content: Record<string, unknown>) {
    inDb
      .prepare(
        `INSERT INTO messages_in (id, seq, timestamp, status, tries, kind, content, series_id)
         VALUES (?, 2, datetime('now'), 'processing', 0, 'task', ?, ?)`,
      )
      .run(id, JSON.stringify(content), id);
  }

  function ack(outDb: InstanceType<typeof Database>, id: string, status: string) {
    outDb
      .prepare(
        "INSERT OR REPLACE INTO processing_ack (message_id, status, status_changed) VALUES (?, ?, datetime('now'))",
      )
      .run(id, status);
  }

  const status = (inDb: InstanceType<typeof Database>, id: string) =>
    (inDb.prepare('SELECT status FROM messages_in WHERE id = ?').get(id) as { status: string }).status;

  it('script-skip:error ack lands the row as a FAILED run (streak-derivable history)', () => {
    const { inDb, outDb } = freshPair();
    seedTask(inDb, 't1', { prompt: 'p', script: 'x' });
    ack(outDb, 't1', 'script-skip:error');

    syncProcessingAcks(inDb, outDb);

    expect(status(inDb, 't1')).toBe('failed');
  });

  it('a settled row is terminal — a lingering ack cannot flip failed back to completed', () => {
    const { inDb, outDb } = freshPair();
    seedTask(inDb, 't1', { prompt: 'p', script: 'x' });
    ack(outDb, 't1', 'script-skip:error');
    syncProcessingAcks(inDb, outDb);

    ack(outDb, 't1', 'completed');
    syncProcessingAcks(inDb, outDb);

    expect(status(inDb, 't1')).toBe('failed');
  });

  it('plain completed ack completes the row as before', () => {
    const { inDb, outDb } = freshPair();
    seedTask(inDb, 't1', { prompt: 'p', script: 'x' });
    ack(outDb, 't1', 'completed');

    syncProcessingAcks(inDb, outDb);

    expect(status(inDb, 't1')).toBe('completed');
  });
});

describe('session-db symlink and non-regular file containment', () => {
  function resetTestDir(): { sessionDir: string; victimDir: string; victimDb: string } {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    const sessionDir = path.join(TEST_DIR, 'session');
    const victimDir = path.join(TEST_DIR, 'victim');
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.mkdirSync(victimDir, { recursive: true });
    const victimDb = path.join(victimDir, 'inbound.db');
    ensureSchema(victimDb, 'inbound');
    const seed = new Database(victimDb);
    try {
      seed
        .prepare(
          `INSERT INTO messages_in (id, seq, timestamp, kind, content)
           VALUES ('victim-1', 2, '2026-01-01T00:00:00.000Z', 'chat', '{"text":"secret"}')`,
        )
        .run();
    } finally {
      seed.close();
    }
    return { sessionDir, victimDir, victimDb };
  }

  function victimIds(victimDb: string): string[] {
    const db = new Database(victimDb, { readonly: true });
    try {
      return (db.prepare('SELECT id FROM messages_in ORDER BY seq').all() as Array<{ id: string }>).map((r) => r.id);
    } finally {
      db.close();
    }
  }

  it('refuses symlinked DB files across all path helpers without modifying the victim', () => {
    const { sessionDir, victimDb } = resetTestDir();
    const linkDb = path.join(sessionDir, 'inbound.db');
    fs.symlinkSync(victimDb, linkDb);

    expect(() => ensureSchema(linkDb, 'inbound')).toThrow();
    expect(() => openInboundDb(linkDb)).toThrow();
    expect(() => openOutboundDb(linkDb)).toThrow();
    expect(() => openOutboundDbRw(linkDb)).toThrow();
    expect(victimIds(victimDb)).toEqual(['victim-1']);
  });

  it('ensureSchema refuses a dangling symlink without creating the target', () => {
    const { sessionDir, victimDir } = resetTestDir();
    const missingTarget = path.join(victimDir, 'never-created.db');
    const linkDb = path.join(sessionDir, 'inbound.db');
    fs.symlinkSync(missingTarget, linkDb);

    expect(() => ensureSchema(linkDb, 'inbound')).toThrow();
    expect(fs.existsSync(missingTarget)).toBe(false);
  });

  it.each(['-journal', '-wal', '-shm'])('refuses a symlinked %s sidecar across all path helpers', (suffix) => {
    const { sessionDir, victimDir } = resetTestDir();
    const dbPath = path.join(sessionDir, 'inbound.db');
    ensureSchema(dbPath, 'inbound');
    const target = path.join(victimDir, `target${suffix}`);
    fs.writeFileSync(target, 'keep');
    fs.symlinkSync(target, `${dbPath}${suffix}`);

    expect(() => ensureSchema(dbPath, 'inbound')).toThrow(/not a regular file/);
    expect(() => openInboundDb(dbPath)).toThrow(/not a regular file/);
    expect(() => openOutboundDb(dbPath)).toThrow(/not a regular file/);
    expect(() => openOutboundDbRw(dbPath)).toThrow(/not a regular file/);
    expect(fs.readFileSync(target, 'utf8')).toBe('keep');
  });

  it('refuses a FIFO and a directory without blocking', () => {
    const { sessionDir } = resetTestDir();
    const fifoPath = path.join(sessionDir, 'fifo.db');
    const dirPath = path.join(sessionDir, 'dir.db');
    execFileSync('mkfifo', [fifoPath]);
    fs.mkdirSync(dirPath);

    for (const target of [fifoPath, dirPath]) {
      expect(() => ensureSchema(target, 'inbound')).toThrow(/not a regular file/);
      expect(() => openInboundDb(target)).toThrow(/not a regular file/);
      expect(() => openOutboundDb(target)).toThrow(/not a regular file/);
      expect(() => openOutboundDbRw(target)).toThrow(/not a regular file/);
    }
  });

  it('refuses a hardlinked DB file across all path helpers', () => {
    const { sessionDir, victimDb } = resetTestDir();
    const hardlinkDb = path.join(sessionDir, 'inbound.db');
    fs.linkSync(victimDb, hardlinkDb);

    expect(() => ensureSchema(hardlinkDb, 'inbound')).toThrow(/single hard link/);
    expect(() => openInboundDb(hardlinkDb)).toThrow(/single hard link/);
    expect(() => openOutboundDb(hardlinkDb)).toThrow(/single hard link/);
    expect(() => openOutboundDbRw(hardlinkDb)).toThrow(/single hard link/);
  });

  it('refuses symlinked parent components across all path helpers', () => {
    const { sessionDir, victimDir } = resetTestDir();
    const nestedVictim = path.join(victimDir, 'nested');
    fs.mkdirSync(nestedVictim, { recursive: true });
    ensureSchema(path.join(nestedVictim, 'inbound.db'), 'inbound');
    const linkParent = path.join(sessionDir, 'link-dir');
    fs.symlinkSync(victimDir, linkParent);

    for (const candidate of [path.join(linkParent, 'inbound.db'), path.join(linkParent, 'nested', 'inbound.db')]) {
      expect(() => ensureSchema(candidate, 'inbound')).toThrow(/not a real directory/);
      expect(() => openInboundDb(candidate)).toThrow(/not a real directory/);
      expect(() => openOutboundDb(candidate)).toThrow(/not a real directory/);
      expect(() => openOutboundDbRw(candidate)).toThrow(/not a real directory/);
    }
  });

  it('keeps journaled writes working through the owned AnchoredDir and tolerates repeated close', () => {
    const { sessionDir } = resetTestDir();
    const inPath = path.join(sessionDir, 'inbound.db');
    const outPath = path.join(sessionDir, 'outbound.db');
    ensureSchema(inPath, 'inbound');
    ensureSchema(outPath, 'outbound');

    const inDb = openInboundDb(inPath);
    try {
      inDb
        .prepare(
          `INSERT INTO messages_in (id, seq, timestamp, kind, content)
           VALUES ('msg-1', 2, '2026-01-01T00:00:00.000Z', 'chat', '{}')`,
        )
        .run();
      inDb
        .prepare(
          `INSERT INTO messages_in (id, seq, timestamp, kind, content)
           VALUES ('msg-2', 4, '2026-01-01T00:00:01.000Z', 'chat', '{}')`,
        )
        .run();
      expect((inDb.prepare('SELECT COUNT(*) AS count FROM messages_in').get() as { count: number }).count).toBe(2);
    } finally {
      inDb.close();
      inDb.close();
    }

    const outRw = openOutboundDbRw(outPath);
    try {
      outRw
        .prepare(
          `INSERT INTO messages_out (id, seq, timestamp, kind, content)
           VALUES ('out-1', 2, '2026-01-01T00:00:00.000Z', 'chat', '{}')`,
        )
        .run();
    } finally {
      outRw.close();
    }

    const outRo = openOutboundDb(outPath);
    try {
      expect((outRo.prepare('SELECT id FROM messages_out').all() as Array<{ id: string }>).map((r) => r.id)).toEqual([
        'out-1',
      ]);
    } finally {
      outRo.close();
    }
  });

  it('anchored *InDir helpers stay on the opened directory and refuse swapped symlinks', () => {
    const { sessionDir, victimDir, victimDb } = resetTestDir();
    const dir = AnchoredDir.open(TEST_DIR, ['session']);
    if (!dir) throw new Error('expected session dir');
    try {
      ensureSchemaInDir(dir, 'inbound.db', 'inbound');
      ensureSchemaInDir(dir, 'outbound.db', 'outbound');
      fs.renameSync(sessionDir, path.join(TEST_DIR, 'session-moved'));
      fs.symlinkSync(victimDir, sessionDir);

      const inDb = openInboundDbInDir(dir, 'inbound.db');
      try {
        inDb
          .prepare(
            `INSERT INTO messages_in (id, seq, timestamp, kind, content)
             VALUES ('own-1', 2, '2026-01-01T00:00:00.000Z', 'chat', '{}')`,
          )
          .run();
      } finally {
        inDb.close();
      }

      const outRw = openOutboundDbRwInDir(dir, 'outbound.db');
      try {
        outRw
          .prepare(
            `INSERT INTO messages_out (id, seq, timestamp, kind, content)
             VALUES ('own-out-1', 2, '2026-01-01T00:00:00.000Z', 'chat', '{}')`,
          )
          .run();
      } finally {
        outRw.close();
      }

      const outRo = openOutboundDbInDir(dir, 'outbound.db');
      try {
        expect((outRo.prepare('SELECT id FROM messages_out').all() as Array<{ id: string }>).map((r) => r.id)).toEqual([
          'own-out-1',
        ]);
      } finally {
        outRo.close();
      }

      expect(victimIds(victimDb)).toEqual(['victim-1']);

      dir.unlink('inbound.db');
      dir.symlink(victimDb, 'inbound.db');
      expect(() => ensureSchemaInDir(dir, 'inbound.db', 'inbound')).toThrow();
      expect(() => openInboundDbInDir(dir, 'inbound.db')).toThrow();
      expect(() => openOutboundDbInDir(dir, 'inbound.db')).toThrow();
      expect(() => openOutboundDbRwInDir(dir, 'inbound.db')).toThrow();
    } finally {
      dir.close();
    }
  });
});
