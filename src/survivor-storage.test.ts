/**
 * A container that outlives a host crash still owns its session storage until
 * it is adopted or gone. On a host that restarted inside its own lease, no
 * sweep may write that storage in between: not to clear a journal, not to
 * clear a processing claim. Real adoption, real sweep, real session DBs; only
 * the container runtime is fake.
 */
import fs from 'fs';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SupervisedHandle, SupervisedSnapshot } from './drivers/session-events.js';

const { TEST_DIR, snapshots, runtime } = vi.hoisted(() => ({
  TEST_DIR: `/tmp/nanoclaw-test-survivor-storage-${process.pid}`,
  snapshots: [] as unknown[],
  runtime: { onList: async (): Promise<void> => {} },
}));

vi.mock('./config.js', async () => ({
  ...(await vi.importActual<typeof import('./config.js')>('./config.js')),
  DATA_DIR: TEST_DIR,
}));
vi.mock('./drivers/index.js', () => ({
  getSessionDriver: () => ({
    listSessions: async () => {
      await runtime.onList();
      return snapshots;
    },
    capabilities: () => ({}),
  }),
  isSessionEventsDriver: () => false,
}));
// The wake itself is not under test, and an unblocked one would build a real spawn.
vi.mock('./request-wake.js', () => ({ requestWake: vi.fn(async () => false) }));

import {
  _resetAdoptionRetryStateForTesting,
  adoptRunningSessions,
  isContainerRunning,
  killContainer,
  retryPendingAdoptions,
} from './container-runner.js';
import { registerHostInstance, renewHostInstanceLease, tryClaimSession } from './db/coordination.js';
import { closeDb, createAgentGroup, createSession, getDb, getSession, initTestDb, runMigrations } from './db/index.js';
import { resetGatewayProvider } from './gateway-providers/index.js';
import { inboundDbPath, outboundDbPath } from './mailbox/sqlite/paths.js';
import { reconcileSession } from './reconcile-session.js';
import { requestWake } from './request-wake.js';
import { initSessionFolder, writeSessionMessage } from './session-manager.js';
import { strandJournal } from './test-utils/strand-journal.js';

const AG = 'ag-1';
const SESS = 'sess-1';
const OLD_HOST = 'previous-run';
const now = () => new Date().toISOString();
const fromNow = (ms: number) => new Date(Date.now() + ms).toISOString();
const journalExists = () => fs.existsSync(`${outboundDbPath(AG, SESS)}-journal`);

function query<T>(file: string, sql: string): T {
  const db = new Database(file, { readonly: true });
  try {
    return db.prepare(sql).get() as T;
  } finally {
    db.close();
  }
}
const claimedCount = () =>
  query<{ n: number }>(outboundDbPath(AG, SESS), "SELECT count(*) n FROM processing_ack WHERE status = 'processing'").n;
const tries = () =>
  query<{ tries: number }>(inboundDbPath(AG, SESS), "SELECT tries FROM messages_in WHERE id = 'm-1'").tries;

describe('storage of a container that survived a host crash', () => {
  beforeEach(async () => {
    vi.mocked(requestWake).mockClear();
    snapshots.length = 0;
    runtime.onList = async () => {};
    _resetAdoptionRetryStateForTesting();
    resetGatewayProvider({
      kind: 'fixture',
      agentSkills: [],
      sessions: {
        ensure: async () => ({ contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' } } } }),
      },
      approvals: { subscribe: async () => {} },
    });
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await runMigrations(await initTestDb());
    await createAgentGroup({ id: AG, name: 'Agent', folder: 'agent', agent_provider: null, created_at: now() });
    await createSession({
      id: SESS,
      agent_group_id: AG,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'running',
      last_active: now(),
      created_at: now(),
    });
    initSessionFolder(AG, SESS);
    await writeSessionMessage(AG, SESS, { id: 'm-1', kind: 'chat', timestamp: now(), content: '{"text":"hi"}' });

    // The host restarted inside its own lease: the survivor's claim still reads as a live peer's.
    await registerHostInstance({
      instanceId: OLD_HOST,
      installId: 'test-install',
      now: now(),
      leaseExpiresAt: fromNow(60_000),
    });
    await tryClaimSession({ sessionId: SESS, instanceId: OLD_HOST, expectedIncarnation: 0, now: now() });
    const callbacks: Array<() => void> = [];
    snapshots.push({
      phase: 'running',
      handle: {
        key: { installSlug: 'test-install', agentGroupId: AG, sessionId: SESS },
        name: 'container-survivor',
        stop: async () => callbacks.forEach((callback) => callback()),
        status: async () => ({ phase: 'running' }),
        onTerminal: (callback: () => void) => callbacks.push(callback),
      } as unknown as SupervisedHandle,
    } as SupervisedSnapshot);
  });

  afterEach(async () => {
    if (isContainerRunning(SESS)) {
      killContainer(SESS, 'test-teardown');
      await vi.waitFor(() => expect(isContainerRunning(SESS)).toBe(false));
    }
    await closeDb();
    fs.rmSync(TEST_DIR, { recursive: true, force: true });
  });

  function claimMessage(): void {
    const db = new Database(outboundDbPath(AG, SESS));
    db.prepare("INSERT INTO processing_ack (message_id, status, status_changed) VALUES ('m-1', 'processing', ?)").run(
      now(),
    );
    db.close();
  }
  const expireLease = () => renewHostInstanceLease(OLD_HOST, fromNow(-1_000));

  it('keeps its journal through the lease and after it, until it is gone', async () => {
    strandJournal(outboundDbPath(AG, SESS));
    await adoptRunningSessions();
    await reconcileSession(SESS);
    expect(journalExists()).toBe(true);

    // Lease over, not adopted yet: nothing but this host's own tracking says it is alive.
    await expireLease();
    await reconcileSession(SESS);
    expect(journalExists()).toBe(true);

    snapshots.length = 0;
    await retryPendingAdoptions();
    await reconcileSession(SESS);
    expect(journalExists()).toBe(false);
  });

  it('keeps the claim on the message it is working on, and that message is not rescheduled', async () => {
    claimMessage();
    await adoptRunningSessions();
    await reconcileSession(SESS);
    await expireLease();
    await reconcileSession(SESS);
    expect(claimedCount()).toBe(1);
    expect(tries()).toBe(0);

    await retryPendingAdoptions();
    expect(isContainerRunning(SESS)).toBe(true);
    expect(claimedCount()).toBe(1);
  });

  // The startup listing failed, so no adoption ran at all: only the runtime knows the container.
  it('keeps its journal when nothing in the host tracks it', async () => {
    strandJournal(outboundDbPath(AG, SESS));
    await expireLease();
    await reconcileSession(SESS);
    expect(journalExists()).toBe(true);
  });

  it('keeps its claim when nothing in the host tracks it', async () => {
    claimMessage();
    await expireLease();
    await reconcileSession(SESS);
    expect(claimedCount()).toBe(1);
    expect(tries()).toBe(0);
  });

  it.each([
    ['tracked', true],
    ['tracked by nothing', false],
  ])('keeps its spent task session open until it is gone (%s)', async (_what, tracked) => {
    await getDb().run('UPDATE sessions SET thread_id = ? WHERE id = ?', 'system:tasks:t-1', SESS);
    if (tracked) await adoptRunningSessions();
    await expireLease();
    await reconcileSession(SESS);
    expect((await getSession(SESS))!.status).toBe('active');

    snapshots.length = 0;
    await retryPendingAdoptions();
    await reconcileSession(SESS);
    expect((await getSession(SESS))!.status).toBe('closed');
  });

  it('leaves a task session open when a task is added while the runtime is asked', async () => {
    await getDb().run('UPDATE sessions SET thread_id = ? WHERE id = ?', 'system:tasks:t-1', SESS);
    await expireLease();
    snapshots.length = 0;
    const onList = vi.fn(async () => {
      if (onList.mock.calls.length > 1) return;
      // Its own connection, as another caller has: a nested mailbox session is refused.
      const db = new Database(inboundDbPath(AG, SESS));
      db.exec(
        `CREATE TEMP TABLE added AS SELECT * FROM messages_in WHERE id = 'm-1';
         UPDATE added SET id = 'task-new', kind = 'task', status = 'pending', seq = seq + 2;
         INSERT INTO messages_in SELECT * FROM added;`,
      );
      db.close();
    });
    runtime.onList = onList;
    await reconcileSession(SESS);
    expect(onList).toHaveBeenCalled();
    expect((await getSession(SESS))!.status).toBe('active');
  });

  it('has its claim cleared once it is really gone', async () => {
    claimMessage();
    snapshots.length = 0;
    await expireLease();
    await reconcileSession(SESS);
    expect(claimedCount()).toBe(0);
    expect(tries()).toBe(1);
  });
});
