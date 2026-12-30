/**
 * Unit tests for the stuck-container decision logic introduced by
 * ACTION-ITEMS item 9. Lives on the pure helper `decideStuckAction` so we
 * don't have to mock the filesystem or the container runner.
 */
import Database from 'better-sqlite3';
import { describe, expect, it, vi } from 'vitest';

// Pin the sweep-timer overrides to unset: these cases assert the built-in
// 30 min / 60 s defaults, not whatever a developer's .env or shell sets.
vi.mock('./config.js', async () => ({
  ...(await vi.importActual<typeof import('./config.js')>('./config.js')),
  ABSOLUTE_CEILING_MS_RAW: '',
  CLAIM_STUCK_MS_RAW: '',
}));

import {
  ABSOLUTE_CEILING_MS,
  CLAIM_STUCK_MS,
  _resetStuckProcessingRowsForTesting,
  decideStuckAction,
  shouldCloseTaskSession,
} from './host-sweep.js';
import type { Session } from './types.js';
import { parseIsoTimestamp } from './mailbox/model.js';
import { wrapSqliteInbound, wrapSqliteOutbound } from './mailbox/sqlite/index.js';

const BASE = Date.parse('2026-04-20T12:00:00.000Z');
const JUST_WITHIN_CEILING_MS = ABSOLUTE_CEILING_MS - 1;
const JUST_OVER_CEILING_MS = ABSOLUTE_CEILING_MS + 1;

function claim(id: string, offsetMs: number) {
  return { messageId: id, statusChanged: new Date(BASE - offsetMs).toISOString() };
}

describe('decideStuckAction', () => {
  it('runs against the built-in defaults', () => {
    expect(ABSOLUTE_CEILING_MS).toBe(30 * 60 * 1000);
    expect(CLAIM_STUCK_MS).toBe(60 * 1000);
  });

  it('returns ok when heartbeat is within the absolute ceiling', () => {
    expect(
      decideStuckAction({
        now: BASE,
        heartbeatMtimeMs: BASE - JUST_WITHIN_CEILING_MS,
        containerState: null,
        claims: [],
      }),
    ).toEqual({ action: 'ok' });
  });

  it('returns kill-ceiling when heartbeat exceeds the absolute ceiling', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [],
    });
    expect(res).toEqual({
      action: 'kill-ceiling',
      heartbeatAgeMs: JUST_OVER_CEILING_MS,
      ceilingMs: ABSOLUTE_CEILING_MS,
    });
  });

  it('skips the ceiling check when no heartbeat file exists and no fallback is known', () => {
    // A freshly-spawned container hasn't produced any SDK events yet, so no
    // heartbeat. Prior behavior treated this as infinitely stale and killed
    // every container within seconds of spawn. With no claims either, we
    // should conclude everything is fine.
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: 0,
      containerState: null,
      claims: [],
    });
    expect(res.action).toBe('ok');
  });

  it('does not kill a spawn within the absolute ceiling when heartbeat is absent', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: 0,
      containerStartedAtMs: BASE - JUST_WITHIN_CEILING_MS,
      containerState: null,
      claims: [],
    });
    expect(res.action).toBe('ok');
  });

  it('kills on ceiling using container spawn time when heartbeat never ticked', () => {
    // Regression: a container spawns, finds nothing that warrants an SDK
    // event, and sits idle indefinitely with no heartbeat file ever created.
    // Prior behavior exempted it from the ceiling check forever.
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: 0,
      containerStartedAtMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [],
    });
    expect(res).toEqual({
      action: 'kill-ceiling',
      heartbeatAgeMs: JUST_OVER_CEILING_MS,
      ceilingMs: ABSOLUTE_CEILING_MS,
    });
  });

  it('prefers a heartbeat over the container spawn time', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_WITHIN_CEILING_MS,
      containerStartedAtMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [],
    });
    expect(res.action).toBe('ok');
  });

  it('kills on claim-stuck when heartbeat is absent AND a claim has aged past tolerance', () => {
    // Hanging fresh container: spawned, picked up a message (claim recorded
    // in processing_ack), but never wrote a heartbeat. Falls through the
    // skipped ceiling check into claim-stuck — which correctly fires.
    const claimedAgeMs = CLAIM_STUCK_MS + 5_000;
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: 0,
      containerState: null,
      claims: [claim('msg-1', claimedAgeMs)],
    });
    expect(res.action).toBe('kill-claim');
  });

  it('extends the ceiling when Bash has a declared timeout longer than 30 min', () => {
    const twoHrMs = 2 * 60 * 60 * 1000;
    const res = decideStuckAction({
      now: BASE,
      // 45 min — over the default ceiling, but under the Bash timeout
      heartbeatMtimeMs: BASE - 45 * 60 * 1000,
      containerState: {
        currentTool: 'Bash',
        toolDeclaredTimeoutMs: twoHrMs,
        toolStartedAt: parseIsoTimestamp(new Date(BASE - 45 * 60 * 1000).toISOString()),
      },
      claims: [],
    });
    expect(res.action).toBe('ok');
  });

  it('returns kill-claim when a claim is past 60s and heartbeat has not moved', () => {
    const claimedAgeMs = CLAIM_STUCK_MS + 10_000;
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - claimedAgeMs - 5_000, // older than the claim
      containerState: null,
      claims: [claim('msg-1', claimedAgeMs)],
    });
    expect(res.action).toBe('kill-claim');
    if (res.action !== 'kill-claim') return;
    expect(res.messageId).toBe('msg-1');
    expect(res.toleranceMs).toBe(CLAIM_STUCK_MS);
  });

  it('does not kill when heartbeat has been touched since the claim', () => {
    const claimedAgeMs = CLAIM_STUCK_MS + 10_000;
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - 2_000, // fresh, updated after the claim
      containerState: null,
      claims: [claim('msg-1', claimedAgeMs)],
    });
    expect(res.action).toBe('ok');
  });

  it('does not kill when claim age is below tolerance', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - CLAIM_STUCK_MS - 10_000, // old, but claim is recent
      containerState: null,
      claims: [claim('msg-1', 5_000)],
    });
    expect(res.action).toBe('ok');
  });

  it('widens per-claim tolerance for a running Bash with long timeout', () => {
    const tenMinMs = 10 * 60 * 1000;
    const res = decideStuckAction({
      now: BASE,
      // 5 min since claim, over the 60s default but under the declared Bash timeout
      heartbeatMtimeMs: BASE - 5 * 60 * 1000 - 5_000,
      containerState: {
        currentTool: 'Bash',
        toolDeclaredTimeoutMs: tenMinMs,
        toolStartedAt: parseIsoTimestamp(new Date(BASE - 5 * 60 * 1000).toISOString()),
      },
      claims: [claim('msg-1', 5 * 60 * 1000)],
    });
    expect(res.action).toBe('ok');
  });

  it('defers the ceiling while a fresh message waits to be claimed', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [],
      unclaimedDue: [{ messageId: 'm-new', dueSince: new Date(BASE - 200).toISOString() }],
    });
    expect(res.action).toBe('ok');
  });

  it('defers the ceiling while a fresh claim waits for its first event', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [claim('m-new', 1_000)],
    });
    expect(res.action).toBe('ok');
  });

  it('stops deferring once an unclaimed message outlives the claim tolerance', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [],
      unclaimedDue: [{ messageId: 'm-old', dueSince: new Date(BASE - CLAIM_STUCK_MS - 1).toISOString() }],
    });
    expect(res.action).toBe('kill-ceiling');
  });

  it('still stops on the ceiling when the only claim is past tolerance', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [claim('m-stuck', CLAIM_STUCK_MS + 1)],
    });
    expect(res.action).toBe('kill-ceiling');
  });

  it('does not let new arrivals keep deferring while an older message waits unclaimed', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [],
      unclaimedDue: [
        { messageId: 'm-old', dueSince: new Date(BASE - CLAIM_STUCK_MS - 1).toISOString() },
        { messageId: 'm-new', dueSince: new Date(BASE - 200).toISOString() },
      ],
    });
    expect(res.action).toBe('kill-ceiling');
  });

  it('does not let a future-dated message defer the ceiling', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - JUST_OVER_CEILING_MS,
      containerState: null,
      claims: [],
      unclaimedDue: [{ messageId: 'm-skew', dueSince: new Date(BASE + 60_000).toISOString() }],
    });
    expect(res.action).toBe('kill-ceiling');
  });

  it('ignores claims with unparseable timestamps', () => {
    const res = decideStuckAction({
      now: BASE,
      heartbeatMtimeMs: BASE - 5_000,
      containerState: null,
      claims: [{ messageId: 'x', statusChanged: 'not-a-date' }],
    });
    expect(res.action).toBe('ok');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Orphan claim cleanup (regression test for the SIGKILL → claim-stuck loop)
//
// Repro of the production bug seen 2026-04-30: container A claimed message M
// (writes processing_ack row with status='processing'). Host kills A by
// absolute-ceiling. Old behavior: messages_in.M was reset to pending but
// processing_ack.M survived. On the next sweep tick, wakeContainer spawned B,
// the same-tick SLA check saw M's stale claim age (hours), and SIGKILL'd B
// before agent-runner could run clearStaleProcessingAcks(). Loop. The fix
// deletes processing_ack 'processing' rows when the host kills/cleans the
// container, breaking the loop atomically.
// ─────────────────────────────────────────────────────────────────────────────

function makeSessionDbs() {
  const rawIn = new Database(':memory:');
  rawIn.exec(`
    CREATE TABLE messages_in (
      id            TEXT PRIMARY KEY,
      seq           INTEGER UNIQUE,
      kind          TEXT NOT NULL,
      timestamp     TEXT NOT NULL,
      status        TEXT DEFAULT 'pending',
      process_after TEXT,
      recurrence    TEXT,
      series_id     TEXT,
      tries         INTEGER DEFAULT 0,
      trigger       INTEGER NOT NULL DEFAULT 1,
      platform_id   TEXT,
      channel_type  TEXT,
      thread_id     TEXT,
      content       TEXT NOT NULL,
      received_at   TEXT
    );
  `);
  const rawOut = new Database(':memory:');
  rawOut.exec(`
    CREATE TABLE processing_ack (
      message_id     TEXT PRIMARY KEY,
      status         TEXT NOT NULL,
      status_changed TEXT NOT NULL
    );
  `);
  return {
    inDb: Object.assign(wrapSqliteInbound(rawIn), { prepare: rawIn.prepare.bind(rawIn) }),
    outDb: Object.assign(wrapSqliteOutbound(rawOut), { prepare: rawOut.prepare.bind(rawOut) }),
  };
}

function fakeSession(): Session {
  return {
    id: 'sess-test',
    agent_group_id: 'ag-test',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: new Date().toISOString(),
  };
}

describe('deleteOrphanProcessingClaims', () => {
  it('removes only processing rows, leaves completed/failed alone', () => {
    const { outDb } = makeSessionDbs();
    const ts = new Date().toISOString();
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-proc', 'processing', ?)").run(ts);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-done', 'completed', ?)").run(ts);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-fail', 'failed', ?)").run(ts);

    const removed = outDb.deleteOrphanProcessingClaims();

    expect(removed).toBe(1);
    const remaining = outDb.prepare('SELECT message_id, status FROM processing_ack ORDER BY message_id').all();
    expect(remaining).toEqual([
      { message_id: 'm-done', status: 'completed' },
      { message_id: 'm-fail', status: 'failed' },
    ]);
  });

  it('returns 0 when nothing to clear', () => {
    const { outDb } = makeSessionDbs();
    expect(outDb.deleteOrphanProcessingClaims()).toBe(0);
  });
});

describe('resetStuckProcessingRows — orphan claim cleanup', () => {
  it('deletes orphan processing_ack rows so next sweep tick does not see them', () => {
    const { inDb, outDb } = makeSessionDbs();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(); // 2h ago

    // messages_in.status stays 'pending' during processing — only the
    // container's processing_ack moves to 'processing'. See
    // src/db/schema.ts header comment on processing_ack.
    inDb
      .prepare(
        "INSERT INTO messages_in (id, seq, kind, timestamp, status, content) VALUES ('m-1', 1, 'chat', ?, 'pending', '{}')",
      )
      .run(claimedAt);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-1', 'processing', ?)").run(claimedAt);

    // Sanity: the orphan claim is what would trip claim-stuck.
    expect(outDb.getProcessingClaims()).toHaveLength(1);

    _resetStuckProcessingRowsForTesting(inDb, outDb, fakeSession(), 'absolute-ceiling');

    // Regression assertion: orphan claim is gone — next sweep tick will see
    // an empty claims list and not kill the freshly respawned container.
    expect(outDb.getProcessingClaims()).toEqual([]);

    // And the message itself was rescheduled with backoff (existing behavior).
    const row = inDb.prepare('SELECT status, tries, process_after FROM messages_in WHERE id = ?').get('m-1') as {
      status: string;
      tries: number;
      process_after: string | null;
    };
    expect(row.status).toBe('pending');
    expect(row.tries).toBe(1);
    expect(row.process_after).not.toBeNull();
  });

  it('still clears orphan claims even when the inbound message has already been retried (skip path)', () => {
    // Edge case: the inbound row was already rescheduled (process_after in
    // future), so the per-message retry loop skips it. The orphan in
    // processing_ack must still be removed — otherwise the bug remains.
    const { inDb, outDb } = makeSessionDbs();
    const claimedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const future = new Date(Date.now() + 60_000).toISOString();

    inDb
      .prepare(
        "INSERT INTO messages_in (id, seq, kind, timestamp, status, process_after, tries, content) VALUES ('m-2', 2, 'chat', ?, 'pending', ?, 1, '{}')",
      )
      .run(claimedAt, future);
    outDb.prepare("INSERT INTO processing_ack VALUES ('m-2', 'processing', ?)").run(claimedAt);

    _resetStuckProcessingRowsForTesting(inDb, outDb, fakeSession(), 'claim-stuck');

    expect(outDb.getProcessingClaims()).toEqual([]);
    const row = inDb.prepare('SELECT tries FROM messages_in WHERE id = ?').get('m-2') as { tries: number };
    expect(row.tries).toBe(1); // not bumped, the skip path held
  });
});

describe('getDueInboundMessages', () => {
  it('lists due trigger messages by the later of receive time and process_after', () => {
    const { inDb } = makeSessionDbs();
    const insert = inDb.prepare(
      `INSERT INTO messages_in (id, kind, timestamp, status, process_after, trigger, content)
       VALUES (?, ?, ?, ?, ?, ?, '{}')`,
    );
    insert.run('chat', 'chat', '2026-04-20T12:00:00.000Z', 'pending', null, 1);
    insert.run('task', 'task', '2026-04-20T11:00:00.000Z', 'pending', '2026-04-20T11:30:00.000Z', 1);
    insert.run('late', 'chat', '2026-04-20T11:00:00.000Z', 'pending', null, 1);
    inDb.prepare("UPDATE messages_in SET received_at = '2026-04-20T12:00:00.000Z' WHERE id = 'late'").run();
    insert.run('context', 'chat', '2026-04-20T12:00:00.000Z', 'pending', null, 0);
    insert.run('system', 'system', '2026-04-20T12:00:00.000Z', 'pending', null, 1);
    insert.run('done', 'chat', '2026-04-20T12:00:00.000Z', 'completed', null, 1);
    insert.run('future', 'task', '2026-04-20T12:00:00.000Z', 'pending', '2999-01-01T00:00:00.000Z', 1);

    expect(inDb.getDueInboundMessages().sort((a, b) => a.messageId.localeCompare(b.messageId))).toEqual([
      { messageId: 'chat', dueSince: '2026-04-20T12:00:00.000Z' },
      { messageId: 'late', dueSince: '2026-04-20T12:00:00.000Z' },
      { messageId: 'task', dueSince: '2026-04-20T11:30:00.000Z' },
    ]);
    // The three due ones and the future task; never the system row, which no new container reads.
    expect(inDb.countPendingMessages()).toBe(4);
    expect(inDb.countDueMessages()).toBe(3);
  });
});

describe('shouldCloseTaskSession', () => {
  it('closes a spent per-task session (no live tasks, no container)', () => {
    expect(shouldCloseTaskSession('system:tasks:task-1', false, 0, 0)).toBe(true);
  });

  it('keeps it while a task is still live (recurring re-armed, or pending/paused)', () => {
    expect(shouldCloseTaskSession('system:tasks:task-1', false, 1, 0)).toBe(false);
  });

  it('keeps it while its container is running (mid-fire)', () => {
    expect(shouldCloseTaskSession('system:tasks:task-1', true, 0, 0)).toBe(false);
  });

  it('keeps it while messages are pending (an approval answered after its container was reaped, or a retry in backoff)', () => {
    expect(shouldCloseTaskSession('system:tasks:task-1', false, 0, 1)).toBe(false);
  });

  it('never touches non-task sessions', () => {
    expect(shouldCloseTaskSession('telegram:12345', false, 0, 0)).toBe(false);
    expect(shouldCloseTaskSession(null, false, 0, 0)).toBe(false);
  });
});
