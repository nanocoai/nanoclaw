/**
 * SQL operations on per-session inbound/outbound DBs.
 *
 * These are NOT the central app DB — they're the cross-mount SQLite files
 * shared between host and container. Callers own the connection lifecycle
 * (open-write-close per op). See session-manager.ts header for invariants.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import Database from 'better-sqlite3';

import { AnchoredDir } from '../../anchored-dir.js';
import { isSafeAttachmentName } from '../../attachment-safety.js';
import { DATA_DIR } from '../../config.js';
import { createInboundRecord } from '../model.js';
import type { InboundWrite } from '../model.js';
import { INBOUND_SCHEMA, OUTBOUND_SCHEMA } from './schema.js';

const SQLITE_SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm'] as const;

function errno(err: unknown): string | undefined {
  return (err as NodeJS.ErrnoException | null)?.code;
}

function assertRegularSingleLink(name: string, st: fs.BigIntStats): void {
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`refusing '${name}': not a regular file`);
  }
  if (st.nlink !== 1n) {
    throw new Error(`refusing '${name}': expected a single hard link`);
  }
}

function assertSafeSidecars(dir: AnchoredDir, name: string): void {
  for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
    const sidecar = `${name}${suffix}`;
    const st = fs.lstatSync(dir.entryAliasPath(sidecar), { bigint: true, throwIfNoEntry: false });
    if (st) assertRegularSingleLink(sidecar, st);
  }
}

/**
 * Verify that `name` inside `dir` is either absent (false) or a regular,
 * non-symlink, single-link file with safe SQLite sidecars (true). Throws if
 * `name` or any sidecar is a symlink, hardlink, or non-regular file.
 */
export function inspectSessionDbInDir(dir: AnchoredDir, name: string): boolean {
  const st = fs.lstatSync(dir.entryAliasPath(name), { bigint: true, throwIfNoEntry: false });
  if (!st) {
    assertSafeSidecars(dir, name);
    return false;
  }
  assertRegularSingleLink(name, st);
  assertSafeSidecars(dir, name);
  return true;
}

function relativeSegmentsWithin(root: string, target: string): string[] | null {
  const resolvedRoot = path.resolve(root);
  const rel = path.relative(resolvedRoot, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null;
  return rel === '' ? [] : rel.split(path.sep);
}

function openParentDir(parent: string): AnchoredDir | null {
  for (const root of [DATA_DIR, os.tmpdir(), '/tmp']) {
    const segments = relativeSegmentsWithin(root, parent);
    if (segments !== null) {
      return AnchoredDir.open(path.resolve(root), segments, false);
    }
  }
  const fsRoot = path.parse(parent).root;
  const segments = relativeSegmentsWithin(fsRoot, parent);
  if (segments === null) return null;
  return AnchoredDir.open(fsRoot, segments, false);
}

function openAnchoredParent(dbPath: string): { dir: AnchoredDir; name: string } {
  if (dbPath.length === 0 || dbPath.includes('\0') || dbPath.endsWith(path.sep) || dbPath.endsWith('/')) {
    throw new Error(`refusing unsafe database path ${JSON.stringify(dbPath)}`);
  }
  const resolved = path.resolve(dbPath);
  const name = path.basename(resolved);
  const parent = path.dirname(resolved);
  if (!isSafeAttachmentName(name) || name === resolved) {
    throw new Error(`refusing unsafe database path ${JSON.stringify(dbPath)}`);
  }
  const dir = openParentDir(parent);
  if (!dir) {
    throw new Error(`database directory does not exist: ${parent}`);
  }
  return { dir, name };
}

function openSafeDatabaseInDir(
  dir: AnchoredDir,
  name: string,
  options: { create?: boolean; readonly?: boolean; journalDelete?: boolean; busyTimeoutMs?: number } = {},
): Database.Database {
  const { create = false, readonly = false, journalDelete = !readonly, busyTimeoutMs } = options;
  assertSafeSidecars(dir, name);
  const entryPath = dir.entryAliasPath(name);
  let fd: number;
  if (create) {
    try {
      fd = dir.openNewFd(name);
    } catch (err) {
      if (errno(err) !== 'EEXIST') throw err;
      fd = dir.openReadFd(name);
    }
  } else {
    fd = dir.openReadFd(name);
  }
  let opened: fs.BigIntStats;
  try {
    opened = fs.fstatSync(fd, { bigint: true });
    assertRegularSingleLink(name, opened);
    const before = fs.lstatSync(entryPath, { bigint: true });
    if (
      before.isSymbolicLink() ||
      !before.isFile() ||
      before.nlink !== 1n ||
      before.dev !== opened.dev ||
      before.ino !== opened.ino
    ) {
      throw new Error(`refusing '${name}': file changed while opening`);
    }
  } finally {
    fs.closeSync(fd);
  }

  // SQLite requires a directory-based pathname (<dirAlias>/<name>) so sidecar
  // files such as `<name>-journal` can be created and deleted alongside it; a
  // `/proc/self/fd/<fileFd>` path breaks journaling. Re-checking lstat and
  // sidecars immediately after open narrows the residual better-sqlite3 TOCTOU
  // window and closes the handle before any pragma or query runs.
  const db = readonly ? new Database(entryPath, { readonly: true }) : new Database(entryPath);
  try {
    const after = fs.lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
    if (
      !after ||
      after.isSymbolicLink() ||
      !after.isFile() ||
      after.nlink !== 1n ||
      after.dev !== opened.dev ||
      after.ino !== opened.ino
    ) {
      throw new Error(`refusing '${name}': file changed while opening`);
    }
    assertSafeSidecars(dir, name);
    if (journalDelete) db.pragma('journal_mode = DELETE');
    if (busyTimeoutMs !== undefined) db.pragma(`busy_timeout = ${busyTimeoutMs}`);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function closeDirWithDb(db: Database.Database, dir: AnchoredDir): Database.Database {
  const originalClose = db.close.bind(db);
  let dirClosed = false;
  db.close = () => {
    try {
      return originalClose();
    } finally {
      if (!dirClosed) {
        dirClosed = true;
        dir.close();
      }
    }
  };
  return db;
}

function openWithOwnedDir(
  dbPath: string,
  open: (dir: AnchoredDir, name: string) => Database.Database,
): Database.Database {
  const { dir, name } = openAnchoredParent(dbPath);
  let db: Database.Database;
  try {
    db = open(dir, name);
  } catch (err) {
    dir.close();
    throw err;
  }
  return closeDirWithDb(db, dir);
}

/** Apply the inbound or outbound schema to a DB file inside a pinned directory. Idempotent. */
export function ensureSchemaInDir(dir: AnchoredDir, name: string, schema: 'inbound' | 'outbound'): void {
  const db = openSafeDatabaseInDir(dir, name, { create: true, journalDelete: true });
  try {
    db.exec(schema === 'inbound' ? INBOUND_SCHEMA : OUTBOUND_SCHEMA);
  } finally {
    db.close();
  }
}

/** Open the inbound DB inside a pinned directory (host reads/writes). Caller owns `dir` lifetime. */
export function openInboundDbInDir(dir: AnchoredDir, name: string): Database.Database {
  return openSafeDatabaseInDir(dir, name, { journalDelete: true, busyTimeoutMs: 5000 });
}

/** Open the outbound DB inside a pinned directory (host reads only). Caller owns `dir` lifetime. */
export function openOutboundDbInDir(dir: AnchoredDir, name: string): Database.Database {
  return openSafeDatabaseInDir(dir, name, { readonly: true, journalDelete: false, busyTimeoutMs: 5000 });
}

/** Open the outbound DB inside a pinned directory with write access. Caller owns `dir` lifetime. */
export function openOutboundDbRwInDir(dir: AnchoredDir, name: string): Database.Database {
  return openSafeDatabaseInDir(dir, name, { journalDelete: true, busyTimeoutMs: 5000 });
}

/** Apply the inbound or outbound schema to a DB file. Idempotent. */
export function ensureSchema(dbPath: string, schema: 'inbound' | 'outbound'): void {
  const { dir, name } = openAnchoredParent(dbPath);
  try {
    ensureSchemaInDir(dir, name, schema);
  } finally {
    dir.close();
  }
}

/** Open the inbound DB for a session (host reads/writes). */
export function openInboundDb(dbPath: string): Database.Database {
  return openWithOwnedDir(dbPath, openInboundDbInDir);
}

/** Open the outbound DB for a session (host reads only). */
export function openOutboundDb(dbPath: string): Database.Database {
  return openWithOwnedDir(dbPath, openOutboundDbInDir);
}

/** Open the outbound DB for a session with write access. Only safe to call when no container is running. */
export function openOutboundDbRw(dbPath: string): Database.Database {
  return openWithOwnedDir(dbPath, openOutboundDbRwInDir);
}

export function upsertSessionRouting(
  db: Database.Database,
  routing: { channel_type: string | null; platform_id: string | null; thread_id: string | null },
): void {
  db.prepare(
    `INSERT INTO session_routing (id, channel_type, platform_id, thread_id)
     VALUES (1, @channel_type, @platform_id, @thread_id)
     ON CONFLICT(id) DO UPDATE SET
       channel_type = excluded.channel_type,
       platform_id  = excluded.platform_id,
       thread_id    = excluded.thread_id`,
  ).run(routing);
}

export interface DestinationRow {
  name: string;
  display_name: string | null;
  type: 'channel' | 'agent';
  channel_type: string | null;
  platform_id: string | null;
  agent_group_id: string | null;
}

export function replaceDestinations(db: Database.Database, entries: DestinationRow[]): void {
  const tx = db.transaction((rows: DestinationRow[]) => {
    db.prepare('DELETE FROM destinations').run();
    const stmt = db.prepare(
      `INSERT INTO destinations (name, display_name, type, channel_type, platform_id, agent_group_id)
       VALUES (@name, @display_name, @type, @channel_type, @platform_id, @agent_group_id)`,
    );
    for (const row of rows) stmt.run(row);
  });
  tx(entries);
}

// ---------------------------------------------------------------------------
// messages_in
// ---------------------------------------------------------------------------

/**
 * Next even seq number for host-owned inbound.db.
 *
 * Exported so the scheduling module's task helpers can maintain the
 * host-writes-even-seq invariant without duplicating the logic. Not part of
 * the general public API — used only by this SQLite driver.
 */
export function nextEvenSeq(db: Database.Database): number {
  const maxSeq = (db.prepare('SELECT COALESCE(MAX(seq), 0) AS m FROM messages_in').get() as { m: number }).m;
  return maxSeq < 2 ? 2 : maxSeq + 2 - (maxSeq % 2);
}

export function insertMessage(db: Database.Database, message: InboundWrite, sequence = nextEvenSeq(db)): void {
  const record = createInboundRecord(message, sequence);
  db.prepare(
    `INSERT INTO messages_in (id, seq, kind, timestamp, status, platform_id, channel_type, thread_id, content, process_after, recurrence, series_id, trigger, source_session_id, on_wake, received_at)
     VALUES (@id, @sequence, @kind, @timestamp, @status, @platformId, @channelType, @threadId, @content, @processAfter, @recurrence, @seriesId, @trigger, @sourceSessionId, @onWake, @receivedAt)`,
  ).run({
    ...record,
    trigger: record.trigger ? 1 : 0,
    onWake: record.onWake ? 1 : 0,
    receivedAt: new Date().toISOString(),
  });
}

export function countDueMessages(db: Database.Database): number {
  return (
    db
      .prepare(
        `SELECT COUNT(*) as count FROM messages_in
       WHERE status = 'pending'
         AND trigger = 1
         AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))`,
      )
      .get() as { count: number }
  ).count;
}

export function getDueInboundMessages(
  db: Database.Database,
): Array<{ id: string; receivedAt: string; processAfter: string | null }> {
  return db
    .prepare(
      `SELECT id, COALESCE(received_at, timestamp) AS receivedAt, process_after AS processAfter FROM messages_in
       WHERE status = 'pending'
         AND trigger = 1
         AND kind != 'system'
         AND (process_after IS NULL OR datetime(process_after) <= datetime('now'))`,
    )
    .all() as Array<{ id: string; receivedAt: string; processAfter: string | null }>;
}

export function markMessageFailed(db: Database.Database, messageId: string): void {
  db.prepare("UPDATE messages_in SET status = 'failed' WHERE id = ?").run(messageId);
}

export function retryWithBackoff(db: Database.Database, messageId: string, backoffSec: number): void {
  const processAfter = new Date(Date.now() + backoffSec * 1000).toISOString();
  db.prepare('UPDATE messages_in SET tries = tries + 1, process_after = ? WHERE id = ?').run(processAfter, messageId);
}

export function getMessageForRetry(
  db: Database.Database,
  messageId: string,
  status: string,
): { id: string; tries: number; processAfter: string | null } | undefined {
  return db
    .prepare('SELECT id, tries, process_after as processAfter FROM messages_in WHERE id = ? AND status = ?')
    .get(messageId, status) as { id: string; tries: number; processAfter: string | null } | undefined;
}

export function syncProcessingAcks(inDb: Database.Database, outDb: Database.Database): void {
  const completed = outDb
    .prepare(
      "SELECT message_id, status FROM processing_ack WHERE status IN ('completed', 'failed', 'script-skip:error')",
    )
    .all() as Array<{ message_id: string; status: string }>;

  if (completed.length === 0) return;

  // `script-skip:error` (pre-task script crashed) lands as a FAILED run —
  // semantically true, and it lets recurrence derive the trailing failed
  // streak from the occurrence rows themselves (no stored counter).
  const completeStmt = inDb.prepare(
    "UPDATE messages_in SET status = 'completed' WHERE id = ? AND status NOT IN ('completed', 'failed')",
  );
  const failStmt = inDb.prepare(
    "UPDATE messages_in SET status = 'failed' WHERE id = ? AND status NOT IN ('completed', 'failed')",
  );
  inDb.transaction(() => {
    for (const { message_id, status } of completed) {
      (status === 'script-skip:error' ? failStmt : completeStmt).run(message_id);
    }
  })();
}

export interface ProcessingClaim {
  message_id: string;
  status_changed: string;
}

/** Return processing_ack rows still in 'processing' with their claim timestamps. */
export function getProcessingClaims(outDb: Database.Database): ProcessingClaim[] {
  return outDb
    .prepare("SELECT message_id, status_changed FROM processing_ack WHERE status = 'processing'")
    .all() as ProcessingClaim[];
}

/**
 * Delete orphan 'processing' rows. Called by the host after killing a
 * container so the leftover claim doesn't trip claim-stuck on the next sweep
 * tick (which would kill the freshly respawned container before its
 * agent-runner can run its own startup cleanup).
 *
 * Safe because the host only writes to outbound.db when no container is
 * running (we just killed it). Returns the number of rows deleted.
 */
export function deleteOrphanProcessingClaims(outDb: Database.Database): number {
  return outDb.prepare("DELETE FROM processing_ack WHERE status = 'processing'").run().changes;
}

export interface ContainerState {
  current_tool: string | null;
  tool_declared_timeout_ms: number | null;
  tool_started_at: string | null;
  updated_at: string;
}

/**
 * Read the container's current tool-in-flight state, if any. Returns null
 * when either the table doesn't exist yet (older session DB) or no tool is
 * active. Host sweep reads this to widen stuck-detection tolerance while
 * Bash is running with a long declared timeout.
 */
export function getContainerState(outDb: Database.Database): ContainerState | null {
  try {
    const row = outDb
      .prepare(
        `SELECT current_tool, tool_declared_timeout_ms, tool_started_at, updated_at
           FROM container_state WHERE id = 1`,
      )
      .get() as ContainerState | undefined;
    return row ?? null;
  } catch {
    // Table not present on older session DBs — treat as "no tool in flight".
    return null;
  }
}

// ---------------------------------------------------------------------------
// messages_out (read-only from host)
// ---------------------------------------------------------------------------

export interface OutboundMessage {
  id: string;
  seq: number | null;
  in_reply_to: string | null;
  timestamp: string;
  deliver_after: string | null;
  recurrence: string | null;
  kind: string;
  platform_id: string | null;
  channel_type: string | null;
  thread_id: string | null;
  content: string;
}

export function getDueOutboundMessages(db: Database.Database): OutboundMessage[] {
  return db
    .prepare(
      `SELECT * FROM messages_out
       WHERE (deliver_after IS NULL OR datetime(deliver_after) <= datetime('now'))
       ORDER BY timestamp ASC`,
    )
    .all() as OutboundMessage[];
}

// ---------------------------------------------------------------------------
// delivered
// ---------------------------------------------------------------------------

export function getDeliveredIds(db: Database.Database): Set<string> {
  return new Set(
    (db.prepare('SELECT message_out_id FROM delivered').all() as Array<{ message_out_id: string }>).map(
      (r) => r.message_out_id,
    ),
  );
}

export function markDelivered(db: Database.Database, messageOutId: string, platformMessageId: string | null): void {
  db.prepare(
    "INSERT OR IGNORE INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, ?, 'delivered', ?)",
  ).run(messageOutId, platformMessageId ?? null, new Date().toISOString());
}

export function markDeliveryFailed(db: Database.Database, messageOutId: string): void {
  db.prepare(
    "INSERT OR IGNORE INTO delivered (message_out_id, platform_message_id, status, delivered_at) VALUES (?, NULL, 'failed', ?)",
  ).run(messageOutId, new Date().toISOString());
}

/** Ensure the delivered table has columns added after initial schema. */
export function migrateDeliveredTable(db: Database.Database): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info('delivered')").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has('platform_message_id')) {
    db.prepare('ALTER TABLE delivered ADD COLUMN platform_message_id TEXT').run();
  }
  if (!cols.has('status')) {
    db.prepare("ALTER TABLE delivered ADD COLUMN status TEXT NOT NULL DEFAULT 'delivered'").run();
  }
}

// LEGACY-COMPAT(v1-tasks): adds columns added to messages_in after the initial
// v2 schema to pre-existing session DBs — this lazy, on-open migration IS the
// upgrade path for old installs (there is no central migration for session
// DBs). No-op on fresh installs where the columns are in the baseline schema.
// Backfills existing rows so invariants hold (series_id = id).
export function migrateMessagesInTable(db: Database.Database): void {
  const cols = new Set(
    (db.prepare("PRAGMA table_info('messages_in')").all() as Array<{ name: string }>).map((c) => c.name),
  );
  if (!cols.has('series_id')) {
    db.prepare('ALTER TABLE messages_in ADD COLUMN series_id TEXT').run();
    db.prepare('UPDATE messages_in SET series_id = id WHERE series_id IS NULL').run();
    db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_in_series ON messages_in(series_id)').run();
  }
  if (!cols.has('trigger')) {
    // All pre-existing rows got written with the old "every inbound wakes
    // the agent" semantics, so backfill 1 and default 1 for new inserts.
    db.prepare('ALTER TABLE messages_in ADD COLUMN trigger INTEGER NOT NULL DEFAULT 1').run();
  }
  if (!cols.has('source_session_id')) {
    // For agent-to-agent return-path routing. NULL on existing rows is fine —
    // their replies fall back to the legacy "newest active session" lookup.
    db.prepare('ALTER TABLE messages_in ADD COLUMN source_session_id TEXT').run();
  }
  if (!cols.has('on_wake')) {
    // 1 = only deliver on the container's first poll (fresh start).
    // All existing rows are normal messages, so default 0.
    db.prepare('ALTER TABLE messages_in ADD COLUMN on_wake INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!cols.has('received_at')) {
    // When the host wrote the row. NULL on existing rows is fine — readers
    // fall back to the platform timestamp.
    db.prepare('ALTER TABLE messages_in ADD COLUMN received_at TEXT').run();
  }
  // Inboxes created before this index existed (see INBOUND_SCHEMA).
  db.prepare('CREATE INDEX IF NOT EXISTS idx_messages_in_trigger_seq ON messages_in("trigger", seq)').run();
}

/**
 * Look up an inbound row's source_session_id by its message id. Returns null
 * if the row doesn't exist or the column is NULL (channel inbound or
 * pre-migration a2a inbound). Used by a2a routing to route replies back to
 * the originating session.
 */
export function getInboundSourceSessionId(db: Database.Database, messageId: string): string | null {
  const row = db.prepare('SELECT source_session_id FROM messages_in WHERE id = ?').get(messageId) as
    { source_session_id: string | null } | undefined;
  return row?.source_session_id ?? null;
}

/**
 * Find the source_session_id of the most recent a2a inbound row from a
 * specific peer (by agent group id). Used as a peer-affinity fallback in
 * a2a routing when an outbound reply has no `in_reply_to` (e.g. the
 * container's send_message MCP tool path didn't thread the batch's
 * in_reply_to through).
 *
 * Heuristic: "the last time this peer talked to me, which session was it?"
 * Returns null when no prior a2a inbound from that peer carries a
 * non-null source_session_id (typical for pre-migration installs).
 */
export function getMostRecentPeerSourceSessionId(db: Database.Database, peerAgentGroupId: string): string | null {
  const row = db
    .prepare(
      `SELECT source_session_id FROM messages_in
        WHERE channel_type = 'agent'
          AND platform_id = ?
          AND source_session_id IS NOT NULL
        ORDER BY seq DESC
        LIMIT 1`,
    )
    .get(peerAgentGroupId) as { source_session_id: string | null } | undefined;
  return row?.source_session_id ?? null;
}
