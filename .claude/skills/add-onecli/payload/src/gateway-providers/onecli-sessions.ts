/**
 * This install's OneCLI agent sessions and grants, by agent group. A
 * session's token is shown once, when it starts, so it is kept here (mode
 * 0600) and reaches that group's containers only. `grants` are the services
 * a skill (or the upgrade from 1.x) gave the group beyond its model key: a
 * new session for the group starts with them. Imported by the skill's setup
 * scripts as well, so it uses node builtins only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface GroupSession {
  id: string;
  /** `oc_agent_...`. Never logged, never written anywhere else. */
  token: string;
  vaultId: string;
}

export interface GroupEntry {
  /** The vault the group's sessions start on; unset means the install's vault (`ONECLI_VAULT_ID`). */
  vaultId?: string;
  session?: GroupSession;
  grants: string[];
}

export interface SessionRecord {
  version: 1;
  groups: Record<string, GroupEntry>;
}

export function sessionRecordFile(dataDir: string): string {
  return path.join(dataDir, 'onecli', 'sessions.json');
}

const PLAIN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const TOKEN = /^oc_agent_[A-Za-z0-9_]+$/;

const isId = (value: unknown): value is string => typeof value === 'string' && PLAIN_ID.test(value);

function isSession(value: unknown): value is GroupSession {
  const session = value as Partial<GroupSession> | null;
  return (
    !!session &&
    typeof session === 'object' &&
    isId(session.id) &&
    typeof session.token === 'string' &&
    TOKEN.test(session.token) &&
    isId(session.vaultId)
  );
}

function isEntry(value: unknown): value is GroupEntry {
  const entry = value as Partial<GroupEntry> | null;
  return (
    !!entry &&
    typeof entry === 'object' &&
    (entry.vaultId === undefined || isId(entry.vaultId)) &&
    (entry.session === undefined || isSession(entry.session)) &&
    Array.isArray(entry.grants) &&
    entry.grants.every(isId)
  );
}

/** A missing file is an empty record; an unreadable one throws rather than start a second session. */
export function readSessionRecord(dataDir: string): SessionRecord {
  const file = sessionRecordFile(dataDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, groups: {} };
    throw err;
  }
  const parsed = JSON.parse(raw) as Partial<SessionRecord> | null;
  const groups = parsed?.groups;
  if (
    parsed?.version !== 1 ||
    !groups ||
    typeof groups !== 'object' ||
    Array.isArray(groups) ||
    !Object.values(groups).every(isEntry)
  ) {
    throw new Error(`${file} must map agent group ids to their OneCLI session and grants`);
  }
  return { version: 1, groups };
}

/** The group's entry, made empty when it has none yet. */
export function groupEntry(record: SessionRecord, groupId: string): GroupEntry {
  record.groups[groupId] ??= { grants: [] };
  return record.groups[groupId];
}

/** The group a OneCLI session belongs to, from this install's record only. */
export function groupForSession(record: SessionRecord, sessionId: string | null): string | undefined {
  if (!sessionId) return undefined;
  return Object.keys(record.groups).find((groupId) => record.groups[groupId].session?.id === sessionId);
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The record lock stayed held past the timeout; the message names the lock file. */
export class SessionRecordLockedError extends Error {}

/**
 * Read, change and write the record under a lock file, so two spawns or a
 * setup script never drop each other's sessions. A lock is never taken over;
 * one left by a crash is named in the error with the writer's host and pid.
 */
export async function updateSessionRecord<T>(
  dataDir: string,
  change: (record: SessionRecord) => T | Promise<T>,
  opts: { lockTimeoutMs?: number } = {},
): Promise<T> {
  const file = sessionRecordFile(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const lock = `${file}.lock`;
  const deadline = Date.now() + (opts.lockTimeoutMs ?? 30_000);
  let fd: number;
  for (;;) {
    try {
      fd = fs.openSync(lock, 'wx', 0o600);
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      if (Date.now() > deadline) {
        throw new SessionRecordLockedError(
          `${lock} is held; retry, or delete it if no NanoClaw setup or host is running`,
        );
      }
      await sleep(25);
    }
  }
  try {
    fs.writeSync(fd, `${os.hostname()} ${process.pid}`);
  } catch (err) {
    fs.rmSync(lock, { force: true });
    throw err;
  } finally {
    fs.closeSync(fd);
  }
  try {
    const record = readSessionRecord(dataDir);
    const result = await change(record);
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(temporary, file);
    return result;
  } finally {
    fs.rmSync(lock, { force: true });
  }
}
