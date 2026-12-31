/**
 * Tests for `handleRecurrence` — specifically the timezone-aware cron
 * interpretation ported from v1 (src/v1/task-scheduler.ts).
 *
 * Core invariant: cron expressions are interpreted in the user's TIMEZONE,
 * not UTC. Without this, `"0 9 * * *"` fires at 09:00 UTC instead of 09:00
 * user-local — a recurring scheduling bug users can't diagnose.
 */
import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ensureSchema, openInboundDb } from '../../mailbox/sqlite/session-db.js';
import { insertTaskRow } from '../../mailbox/sqlite/tasks.js';
import { wrapSqliteInbound } from '../../mailbox/sqlite/index.js';
import { handleRecurrence, scriptBackoffMinutes } from './recurrence.js';
import type { Session } from '../../types.js';

// Pin a non-UTC zone so the tz-interpretation test is exact even on UTC CI.
// Asia/Tokyo is UTC+9 with no DST: "0 9 * * *" must land at 00:00:00Z sharp.
vi.mock('../../config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config.js')>();
  return { ...actual, TIMEZONE: 'Asia/Tokyo', GROUPS_DIR: '/tmp/nanoclaw-recurrence-test/groups' };
});

// The auto-pause note goes through the shared appendRunLog helper, which
// resolves the group folder from the central DB — mock it to a fixed folder.
vi.mock('../../db/agent-groups.js', () => ({
  getAgentGroup: (id: string) => (id === 'ag-test' ? { id, folder: 'g-test' } : undefined),
}));

// resolveGroupTimezone reads the group's config row from the central DB
// (not initialized here). Default: no override → falls back to the mocked
// install TIMEZONE; individual tests set an override to test precedence.
const containerConfigState = vi.hoisted(() => ({ timezone: null as string | null }));
vi.mock('../../db/container-configs.js', () => ({
  getContainerConfig: () => ({ timezone: containerConfigState.timezone }),
}));

const TEST_DIR = '/tmp/nanoclaw-recurrence-test';
const DB_PATH = path.join(TEST_DIR, 'inbound.db');

function freshDb() {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  ensureSchema(DB_PATH, 'inbound');
  return openInboundDb(DB_PATH);
}

function fakeSession(): Session {
  return {
    id: 'sess-test',
    agent_group_id: 'ag-test',
    messaging_group_id: 'mg-test',
    thread_id: null,
    status: 'active',
    created_at: new Date().toISOString(),
    last_active: new Date().toISOString(),
    container_status: 'stopped',
  } as Session;
}

afterEach(() => {
  containerConfigState.timezone = null;
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
});

describe('handleRecurrence', () => {
  it('clones a completed recurring task with a next-run in the future', async () => {
    const db = freshDb();
    insertTaskRow(db, {
      id: 'task-1',
      seriesId: 'task-1',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: '0 9 * * *', // every day at 09:00 (user TZ)
      content: JSON.stringify({ prompt: 'daily digest' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-1'`).run();

    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const rows = db
      .prepare(`SELECT id, status, process_after, recurrence, series_id FROM messages_in ORDER BY seq`)
      .all() as Array<{
      id: string;
      status: string;
      process_after: string;
      recurrence: string | null;
      series_id: string;
    }>;
    expect(rows).toHaveLength(2);
    const original = rows.find((r) => r.id === 'task-1')!;
    const follow = rows.find((r) => r.id !== 'task-1')!;
    expect(original.recurrence).toBeNull();
    expect(follow.status).toBe('pending');
    expect(follow.recurrence).toBe('0 9 * * *');
    expect(follow.series_id).toBe('task-1');
    expect(new Date(follow.process_after).getTime()).toBeGreaterThan(Date.now());
  });

  it('interprets the cron expression in TIMEZONE, not UTC (the v1 regression)', async () => {
    const db = freshDb();
    insertTaskRow(db, {
      id: 'task-tz',
      seriesId: 'task-tz',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: '0 9 * * *', // 09:00 Asia/Tokyo === 00:00 UTC, exactly
      content: JSON.stringify({ prompt: 'daily digest' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-tz'`).run();

    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const follow = db.prepare(`SELECT process_after FROM messages_in WHERE id != 'task-tz'`).get() as {
      process_after: string;
    };
    // Drop the `{ tz }` option in recurrence.ts and this reads
    // T09:00:00 (09:00 UTC) instead — red, even on a UTC CI runner.
    expect(follow.process_after).toMatch(/T00:00:00/);
  });

  it('re-arms in the group timezone override, not the install TIMEZONE', async () => {
    // Install tz is pinned to Asia/Tokyo above; the group override must win.
    // Asia/Kolkata is UTC+5:30 with no DST: 09:00 local === 03:30 UTC, exactly.
    containerConfigState.timezone = 'Asia/Kolkata';
    const db = freshDb();
    insertTaskRow(db, {
      id: 'task-group-tz',
      seriesId: 'task-group-tz',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: '0 9 * * *',
      content: JSON.stringify({ prompt: 'daily digest' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-group-tz'`).run();

    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const follow = db.prepare(`SELECT process_after FROM messages_in WHERE id != 'task-group-tz'`).get() as {
      process_after: string;
    };
    expect(follow.process_after).toMatch(/T03:30:00/);
  });

  it('does not clone rows whose recurrence is already cleared', async () => {
    const db = freshDb();
    insertTaskRow(db, {
      id: 'task-1',
      seriesId: 'task-1',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: null,
      content: JSON.stringify({ prompt: 'one-off' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-1'`).run();

    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const count = (db.prepare(`SELECT COUNT(*) AS c FROM messages_in`).get() as { c: number }).c;
    expect(count).toBe(1);
  });

  it('clears a malformed cron string instead of re-erroring on every sweep tick', async () => {
    const db = freshDb();
    insertTaskRow(db, {
      id: 'task-1',
      seriesId: 'task-1',
      processAfter: '2020-01-01T00:00:00.000Z',
      // cron-parser rejects min>max ranges ("21-5") — the string observed in
      // the wild after an agent hand-wrote a wrap-around range.
      recurrence: '0 21-5 * * *',
      content: JSON.stringify({ prompt: 'night shift' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-1'`).run();

    await handleRecurrence(db, fakeSession());

    // The dead string is retired in place: no clone inserted, recurrence
    // cleared — the next sweep tick won't parse (and error on) it again.
    const count = (db.prepare(`SELECT COUNT(*) AS c FROM messages_in`).get() as { c: number }).c;
    expect(count).toBe(1);
    const row = db.prepare(`SELECT recurrence FROM messages_in WHERE id='task-1'`).get() as {
      recurrence: string | null;
    };
    expect(row.recurrence).toBeNull();
  });
});

describe('handleRecurrence — a schedule that cannot be read', () => {
  function seedCompleted(db: ReturnType<typeof freshDb>, recurrence: string) {
    insertTaskRow(db, {
      id: 'task-bad',
      seriesId: 'task-bad',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence,
      content: JSON.stringify({ prompt: 'weekly' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-bad'`).run();
  }
  const rows = (db: ReturnType<typeof freshDb>) =>
    db.prepare(`SELECT id, status, recurrence, series_id FROM messages_in ORDER BY seq`).all() as Array<{
      id: string;
      status: string;
      recurrence: string | null;
      series_id: string;
    }>;

  it('pauses the series, keeps its schedule, and leaves a note saying how to repair it', async () => {
    const db = freshDb();
    seedCompleted(db, '0 99 * * *');
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const [original, next] = rows(db);
    expect(original.recurrence).toBeNull();
    expect(next).toMatchObject({ status: 'paused', recurrence: '0 99 * * *', series_id: 'task-bad' });
    const note = fs.readFileSync(path.join(TEST_DIR, 'groups', 'g-test', 'tasks', 'task-bad.md'), 'utf8');
    expect(note).toContain('cannot be read');
    expect(note).toContain('ncl tasks update --id task-bad --recurrence');
    expect(note).toContain('ncl tasks resume task-bad');
  });

  it('pauses a failed occurrence the same way', async () => {
    const db = freshDb();
    seedCompleted(db, '0 99 * * *');
    db.prepare(`UPDATE messages_in SET status='failed' WHERE id='task-bad'`).run();
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());
    expect(rows(db)[1]).toMatchObject({ status: 'paused', recurrence: '0 99 * * *' });
  });

  it('does not act on the series again on later sweeps', async () => {
    const db = freshDb();
    seedCompleted(db, 'not a cron');
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());
    expect(rows(db)).toHaveLength(2);
  });

  it('still re-arms the other series in the same sweep', async () => {
    const db = freshDb();
    seedCompleted(db, '0 99 * * *');
    insertTaskRow(db, {
      id: 'task-ok',
      seriesId: 'task-ok',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence: '0 9 * * *',
      content: JSON.stringify({ prompt: 'daily' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-ok'`).run();
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const armed = rows(db).filter((r) => r.series_id === 'task-ok' && r.id !== 'task-ok');
    expect(armed).toMatchObject([{ status: 'pending', recurrence: '0 9 * * *' }]);
  });

  it.each([
    ['duplicate Sunday', '0 9 * * 0,7'],
    ['duplicate zero in list', '0,*/15 * * * *'],
    ['leading slash step', '/15 * * * *'],
  ])('keeps legacy %s schedule (%s) running across two consecutive sweeps', async (_label, recurrence) => {
    const db = freshDb();
    insertTaskRow(db, {
      id: 'task-legacy',
      seriesId: 'task-legacy',
      processAfter: '2020-01-01T00:00:00.000Z',
      recurrence,
      content: JSON.stringify({ prompt: 'legacy recurring task' }),
    });
    db.prepare(`UPDATE messages_in SET status='completed' WHERE id='task-legacy'`).run();

    await handleRecurrence(wrapSqliteInbound(db), fakeSession());
    const afterFirst = rows(db);
    expect(afterFirst).toHaveLength(2);
    expect(afterFirst[1]).toMatchObject({ status: 'pending', recurrence, series_id: 'task-legacy' });

    db.prepare(`UPDATE messages_in SET status='completed' WHERE id = ?`).run(afterFirst[1].id);
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());
    const afterSecond = rows(db);
    expect(afterSecond).toHaveLength(3);
    expect(afterSecond[2]).toMatchObject({ status: 'pending', recurrence, series_id: 'task-legacy' });
  });
});

describe('handleRecurrence — script-failure backoff (streak derived from failed runs)', () => {
  // A series whose last `fails` occurrences all landed as FAILED (script-skip:error
  // runs, as synced by syncProcessingAcks). Only the newest row keeps recurrence —
  // older occurrences had theirs cleared when they were re-armed. fails=0 seeds one
  // healthy completed run.
  function seedFailedStreak(db: ReturnType<typeof freshDb>, fails: number) {
    const rows = Math.max(fails, 1);
    for (let i = 0; i < rows; i++) {
      insertTaskRow(db, {
        id: `task-s-${i}`,
        seriesId: 'task-s-0',
        processAfter: '2020-01-01T00:00:00.000Z',
        recurrence: i === rows - 1 ? '* * * * *' : null, // every minute — raw cron next is ~+1min
        content: JSON.stringify({ prompt: 'monitor', script: 'exit 1' }),
      });
      db.prepare(`UPDATE messages_in SET status = ? WHERE id = ?`).run(
        fails === 0 ? 'completed' : 'failed',
        `task-s-${i}`,
      );
    }
    return `task-s-${rows - 1}`; // the row carrying recurrence
  }

  const clone = (db: ReturnType<typeof freshDb>) =>
    db.prepare(`SELECT status, process_after, recurrence FROM messages_in WHERE id NOT LIKE 'task-s-%'`).get() as {
      status: string;
      process_after: string;
      recurrence: string | null;
    };

  it('exports the documented 2,4,8,…,60 progression', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(scriptBackoffMinutes)).toEqual([2, 4, 8, 16, 32, 60, 60]);
  });

  it('pushes the clone past raw cron cadence while the script is failing', async () => {
    const db = freshDb();
    seedFailedStreak(db, 3); // streak 3 → backoff 8 min; cron next ≈ +1 min
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const next = clone(db);
    expect(next.status).toBe('pending');
    const deltaMin = (new Date(next.process_after).getTime() - Date.now()) / 60_000;
    expect(deltaMin).toBeGreaterThan(7); // backoff won over the 1-min cron grid
  });

  it('a healthy series (trailing run completed) re-arms on the raw cron grid', async () => {
    const db = freshDb();
    seedFailedStreak(db, 0);
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const next = clone(db);
    expect(next.status).toBe('pending');
    const deltaMin = (new Date(next.process_after).getTime() - Date.now()) / 60_000;
    expect(deltaMin).toBeLessThan(2); // no backoff applied
  });

  it('auto-pauses the series at the cap instead of re-arming', async () => {
    const db = freshDb();
    const liveId = seedFailedStreak(db, 8);
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    const next = clone(db);
    expect(next.status).toBe('paused'); // `ncl tasks resume` revives in place
    expect(next.recurrence).toBe('* * * * *');
    const original = db.prepare(`SELECT recurrence FROM messages_in WHERE id = ?`).get(liveId) as {
      recurrence: string | null;
    };
    expect(original.recurrence).toBeNull(); // not re-cloned next sweep
  });

  it('writes the auto-pause note into the series run log via the shared appendRunLog', async () => {
    const db = freshDb();
    seedFailedStreak(db, 8);
    await handleRecurrence(wrapSqliteInbound(db), fakeSession());

    // Same file + format appendRunLog owns: groups/<folder>/tasks/<series>.md
    const logFile = path.join(TEST_DIR, 'groups', 'g-test', 'tasks', 'task-s-0.md');
    expect(fs.existsSync(logFile)).toBe(true);
    const content = fs.readFileSync(logFile, 'utf8');
    expect(content).toContain('auto-paused after 8 consecutive script failures');
    expect(content).toContain('ncl tasks resume task-s-0');
    expect(content).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2} — /m); // appendRunLog's local-time stamp
  });
});
