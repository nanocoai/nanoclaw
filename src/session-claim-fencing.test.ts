/**
 * The session_claims rows are the fencing authority: a lost CAS blocks
 * adoption/spawn of a duplicate, a stale finish cannot stomp a newer
 * incarnation's bookkeeping, and a respawn intent survives the process that
 * wrote it.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { SupervisedHandle, SupervisedSnapshot } from './drivers/session-events.js';

const snapshots: SupervisedSnapshot[] = [];
vi.mock('./drivers/index.js', () => ({
  getSessionDriver: () => ({
    listSessions: async () => snapshots,
    capabilities: () => ({}),
  }),
  isSessionEventsDriver: () => false,
}));

import {
  _resetAdoptionRetryStateForTesting,
  _setFinishFenceScheduleForTesting,
  adoptRunningSessions,
  honorPendingStopIntents,
  isContainerRunning,
  killContainer,
  retryPendingAdoptions,
  wakeContainer,
} from './container-runner.js';
import { getSessionClaim, setStopIntent, tryClaimSession } from './db/coordination.js';
import {
  initTestDb,
  closeDb,
  runMigrations,
  createAgentGroup,
  createSession,
  deleteSession,
  getSession,
  updateSession,
} from './db/index.js';
import { resetGatewayProvider } from './gateway-providers/index.js';
import type { Session } from './types.js';

function now(): string {
  return new Date().toISOString();
}

interface FakeHandleControls {
  handle: SupervisedHandle;
  fireTerminal(): void;
  stopped: string[];
}

function fakeHandle(sessionId: string, name: string): FakeHandleControls {
  const terminalCallbacks: Array<(failure?: unknown) => void> = [];
  const stopped: string[] = [];
  const handle = {
    key: { installSlug: 'test-install', agentGroupId: 'ag-1', sessionId },
    name,
    async start() {},
    async stop(reason: string) {
      stopped.push(reason);
      for (const callback of terminalCallbacks) callback(undefined);
    },
    async status() {
      return { phase: 'running' };
    },
    onTerminal(callback: (failure?: unknown) => void) {
      terminalCallbacks.push(callback);
    },
  } as unknown as SupervisedHandle;
  return {
    handle,
    stopped,
    fireTerminal: () => {
      for (const callback of terminalCallbacks) callback(undefined);
    },
  };
}

async function seedSession(id = 'sess-1'): Promise<void> {
  await createSession({
    id,
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: now(),
    created_at: now(),
  });
}

beforeEach(async () => {
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: {
      ensure: async () => ({ contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' } } } }),
    },
    approvals: { subscribe: async () => {} },
  });
  snapshots.length = 0;
  _resetAdoptionRetryStateForTesting();
  _setFinishFenceScheduleForTesting();
  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: now(),
  });
  await seedSession();
});

afterEach(async () => {
  if (isContainerRunning('sess-1')) {
    killContainer('sess-1', 'test-teardown');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
  }
  await closeDb();
});

describe('claim-fenced adoption', () => {
  it('losing the claim CAS skips adoption and leaves the container alone', async () => {
    // The CAS race itself is proven at the db layer (coordination.test.ts);
    // here we force the loss to pin the runner's abort behavior: no adoption,
    // no registry entry, and — critically — the container is NOT stopped,
    // because it belongs to whichever claimant won.
    const coordination = await import('./db/coordination.js');
    const casSpy = vi.spyOn(coordination, 'tryClaimSession').mockResolvedValueOnce(null);

    const controls = fakeHandle('sess-1', 'container-theirs');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);

    const { adopted, stopped } = await adoptRunningSessions();
    casSpy.mockRestore();

    expect(adopted).toBe(0);
    expect(stopped).toBe(0);
    expect(isContainerRunning('sess-1')).toBe(false);
    expect(controls.stopped).toHaveLength(0);
  });

  it('a takeover of a crashed claimant still works: sequential claims win with a fresh read', async () => {
    // A dead process's claim must never wedge the session — a later claimant
    // reads the current incarnation and takes over. (Refusing claims held by
    // a LIVE process is the lease-liveness check that arrives when the
    // host-instance branch converges with this one.)
    await tryClaimSession({ sessionId: 'sess-1', instanceId: 'crashed-host:1', expectedIncarnation: 0, now: now() });

    const controls = fakeHandle('sess-1', 'container-adopted');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
    const { adopted } = await adoptRunningSessions();
    expect(adopted).toBe(1);
    const claim = await getSessionClaim('sess-1');
    expect(claim?.incarnation).toBe(2);
    expect(claim?.claimed_by).toMatch(/:\d+$/);
  });
});

describe('stale-finish fencing', () => {
  it('a finish from a superseded incarnation does not stomp the fresh claim or the session status', async () => {
    const controls = fakeHandle('sess-1', 'container-old');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();
    expect((await getSessionClaim('sess-1'))?.incarnation).toBe(1);

    // A newer claimant (fresh spawn elsewhere) fences incarnation 1 out.
    await tryClaimSession({ sessionId: 'sess-1', instanceId: 'other-host:999', expectedIncarnation: 1, now: now() });

    const onExit = vi.fn();
    killContainer('sess-1', 'stale-kill', onExit);
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));

    // Status untouched (the fresh incarnation is running), callbacks skipped,
    // the newer claim intact.
    expect((await getSession('sess-1'))?.container_status).toBe('running');
    expect(onExit).not.toHaveBeenCalled();
    const claim = await getSessionClaim('sess-1');
    expect(claim?.claimed_by).toBe('other-host:999');
    expect(claim?.incarnation).toBe(2);
  });

  it('a terminal event from a replaced runtime never finalizes the current one', async () => {
    const old = fakeHandle('sess-1', 'container-old');
    snapshots.push({ handle: old.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();

    // A second adoption pass replaces the registered runtime (same process,
    // fresh handle) without the old runtime ever finishing.
    snapshots.length = 0;
    const fresh = fakeHandle('sess-1', 'container-new');
    snapshots.push({ handle: fresh.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();
    expect((await getSessionClaim('sess-1'))?.incarnation).toBe(2);

    // The old handle's late terminal event must resolve only itself.
    old.fireTerminal();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(isContainerRunning('sess-1')).toBe(true);
    expect((await getSession('sess-1'))?.container_status).toBe('running');
    expect((await getSessionClaim('sess-1'))?.incarnation).toBe(2);
  });
});

describe('durable respawn intent', () => {
  it('honors respawn_after_stop for a session with no container, clearing it on a successful wake', async () => {
    await setStopIntent('sess-1', 'respawn_after_stop', now());
    const wake = vi.fn(async (_session: Session) => true);

    await honorPendingStopIntents(wake);
    expect(wake).toHaveBeenCalledTimes(1);
    expect(wake.mock.calls[0][0].id).toBe('sess-1');
    expect((await getSessionClaim('sess-1'))?.stop_intent).toBeNull();
  });

  it('keeps the intent when the wake fails, for the next recovery pass', async () => {
    await setStopIntent('sess-1', 'respawn_after_stop', now());
    const wake = vi.fn(async (_session: Session) => false);

    await honorPendingStopIntents(wake);
    expect((await getSessionClaim('sess-1'))?.stop_intent).toBe('respawn_after_stop');
  });

  it('re-issues the interrupted kill when the container outlived the host, then respawns', async () => {
    const controls = fakeHandle('sess-1', 'container-survivor');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();
    await setStopIntent('sess-1', 'respawn_after_stop', now());

    const wake = vi.fn(async (_session: Session) => true);
    await honorPendingStopIntents(wake);

    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
    expect(controls.stopped).toContain('restart-intent-recovery');
    await vi.waitFor(async () => {
      expect(wake).toHaveBeenCalledTimes(1);
      expect((await getSessionClaim('sess-1'))?.stop_intent).toBeNull();
    });
  });

  it('clears an intent left on a closed session without waking anything', async () => {
    await seedSession('sess-closed');
    const db = (await import('./db/connection.js')).getDb();
    await db.run("UPDATE sessions SET status = 'closed' WHERE id = ?", 'sess-closed');
    await setStopIntent('sess-closed', 'respawn_after_stop', now());

    const wake = vi.fn(async (_session: Session) => true);
    await honorPendingStopIntents(wake);
    expect(wake).not.toHaveBeenCalled();
    expect((await getSessionClaim('sess-closed'))?.stop_intent).toBeNull();
  });
});

describe('fail-closed adoption', () => {
  it('a claim write failure leaves the container unadopted and untouched; the wake path reclaims it', async () => {
    const coordination = await import('./db/coordination.js');
    const casSpy = vi.spyOn(coordination, 'tryClaimSession').mockRejectedValueOnce(new Error('store down'));

    const controls = fakeHandle('sess-1', 'container-alive');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);

    const { adopted, stopped } = await adoptRunningSessions();
    expect(adopted).toBe(0);
    expect(stopped).toBe(0);
    // Untouched: no registry entry, no stop, no unfenced claim.
    expect(isContainerRunning('sess-1')).toBe(false);
    expect(controls.stopped).toHaveLength(0);
    expect(await getSessionClaim('sess-1')).toBeUndefined();

    // Store is back: the wake path reclaims the surviving container instead of
    // spawning a duplicate — and the adoption is fenced this time.
    const woke = await wakeContainer((await getSession('sess-1'))!);
    expect(woke).toBe(true);
    expect(isContainerRunning('sess-1')).toBe(true);
    const claim = await getSessionClaim('sess-1');
    expect(claim?.incarnation).toBe(1);
    casSpy.mockRestore();
  });

  it('the wake path spawns nothing while the store is still down', async () => {
    const coordination = await import('./db/coordination.js');
    const casSpy = vi.spyOn(coordination, 'tryClaimSession').mockRejectedValue(new Error('store down'));

    const controls = fakeHandle('sess-1', 'container-alive');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();

    const woke = await wakeContainer((await getSession('sess-1'))!);
    expect(woke).toBe(false);
    expect(isContainerRunning('sess-1')).toBe(false);
    expect(controls.stopped).toHaveLength(0);
    casSpy.mockRestore();
  });

  it('a pending stop intent is deferred while the session awaits fenced adoption', async () => {
    await setStopIntent('sess-1', 'respawn_after_stop', now());
    const coordination = await import('./db/coordination.js');
    const casSpy = vi.spyOn(coordination, 'tryClaimSession').mockRejectedValueOnce(new Error('store down'));
    const controls = fakeHandle('sess-1', 'container-alive');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();
    casSpy.mockRestore();

    const wake = vi.fn().mockResolvedValue(true);
    await honorPendingStopIntents(wake);
    expect(wake).not.toHaveBeenCalled();
    // The intent row survives for the pass that runs after fenced adoption.
    expect((await getSessionClaim('sess-1'))?.stop_intent).toBe('respawn_after_stop');
  });

  async function deferAdoption(): Promise<FakeHandleControls> {
    const coordination = await import('./db/coordination.js');
    vi.spyOn(coordination, 'tryClaimSession').mockRejectedValueOnce(new Error('store down'));
    const controls = fakeHandle('sess-1', 'container-alive');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();
    expect(controls.stopped).toHaveLength(0);
    return controls;
  }

  // The deferred retry follows startup adoption's rules once the store answers.
  it('the sweep retry adopts a deferred container whose session is still active', async () => {
    const controls = await deferAdoption();

    await retryPendingAdoptions();

    expect(isContainerRunning('sess-1')).toBe(true);
    expect(controls.stopped).toHaveLength(0);
  });

  it('the sweep retry stops a deferred container whose session was closed or deleted', async () => {
    const closed = await deferAdoption();
    await updateSession('sess-1', { status: 'closed' });
    await retryPendingAdoptions();
    expect(closed.stopped).toEqual(['orphan-at-startup']);

    snapshots.length = 0;
    await updateSession('sess-1', { status: 'active' });
    const deleted = await deferAdoption();
    await deleteSession('sess-1');
    await retryPendingAdoptions();
    expect(deleted.stopped).toEqual(['orphan-at-startup']);
    expect(isContainerRunning('sess-1')).toBe(false);
  });

  it('a wake from a stale snapshot does not respawn a session closed before its retry', async () => {
    const controls = await deferAdoption();
    const stale = (await getSession('sess-1'))!;
    await updateSession('sess-1', { status: 'closed' });
    const groups = await import('./db/agent-groups.js');
    const groupLookups = vi.spyOn(groups, 'getAgentGroup');

    await wakeContainer(stale);

    expect(controls.stopped).toEqual(['orphan-at-startup']);
    expect(groupLookups).not.toHaveBeenCalled();
    groupLookups.mockRestore();
  });

  it('a wake waiting on the sweep retry does not restart a session the retry found closed', async () => {
    const controls = await deferAdoption();
    const stale = (await getSession('sess-1'))!;
    await updateSession('sess-1', { status: 'closed' });
    // A spawn would read the group first; end it there so nothing is written.
    const groups = await import('./db/agent-groups.js');
    const groupLookups = vi.spyOn(groups, 'getAgentGroup').mockResolvedValue(undefined);

    try {
      const sweep = retryPendingAdoptions();
      const woke = wakeContainer(stale);
      await sweep;

      expect(await woke).toBe(false);
      expect(controls.stopped).toEqual(['orphan-at-startup']);
      expect(groupLookups).not.toHaveBeenCalled();
    } finally {
      groupLookups.mockRestore();
    }
  });

  it('a wake waiting on the sweep retry goes on to reopen a closed session that has a due answer', async () => {
    const controls = await deferAdoption();
    const stale = (await getSession('sess-1'))!;
    await updateSession('sess-1', { status: 'closed' });
    // An approval answer waits in the inbox.
    const sessionManager = await import('./session-manager.js');
    const due = vi.spyOn(sessionManager, 'withExistingMailboxSession').mockResolvedValue(1 as never);
    // A spawn would read the group first; end it there so nothing is written.
    const groups = await import('./db/agent-groups.js');
    const groupLookups = vi.spyOn(groups, 'getAgentGroup').mockResolvedValue(undefined);

    try {
      const sweep = retryPendingAdoptions();
      const woke = wakeContainer(stale);
      await sweep;

      expect(await woke).toBe(true);
      expect(controls.stopped).toEqual(['orphan-at-startup']);
      expect((await getSession('sess-1'))?.status).toBe('active');
      expect(groupLookups).toHaveBeenCalled();
    } finally {
      groupLookups.mockRestore();
      due.mockRestore();
    }
  });

  it('a deferred container whose stop failed is stopped by a later retry, never adopted', async () => {
    const controls = await deferAdoption();
    const stop = controls.handle.stop.bind(controls.handle);
    controls.handle.stop = vi.fn(async () => Promise.reject(new Error('daemon refused')));
    resetGatewayProvider({
      kind: 'fixture',
      agentSkills: [],
      sessions: { ensure: async () => Promise.reject(new Error('gateway down')) },
      approvals: { subscribe: async () => {} },
    });
    await retryPendingAdoptions();
    // While the stop keeps failing, a wake spawns nothing beside it.
    expect(await wakeContainer((await getSession('sess-1'))!)).toBe(false);
    controls.handle.stop = stop;
    resetGatewayProvider({
      kind: 'fixture',
      agentSkills: [],
      sessions: {
        ensure: async () => ({ contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' } } } }),
      },
      approvals: { subscribe: async () => {} },
    });

    await retryPendingAdoptions();

    expect(controls.stopped).toEqual(['gateway-adoption-failed']);
    expect(isContainerRunning('sess-1')).toBe(false);
  });

  it('a retried stop leaves the container alone once a live peer holds the claim', async () => {
    const controls = await deferAdoption();
    const stop = controls.handle.stop.bind(controls.handle);
    controls.handle.stop = vi.fn(async () => Promise.reject(new Error('daemon refused')));
    resetGatewayProvider({
      kind: 'fixture',
      agentSkills: [],
      sessions: { ensure: async () => Promise.reject(new Error('gateway down')) },
      approvals: { subscribe: async () => {} },
    });
    await retryPendingAdoptions();
    controls.handle.stop = stop;
    const coordination = await import('./db/coordination.js');
    const casSpy = vi.spyOn(coordination, 'tryClaimSession').mockResolvedValueOnce(null);

    await retryPendingAdoptions();
    await retryPendingAdoptions();
    casSpy.mockRestore();

    expect(controls.stopped).toHaveLength(0);
  });

  it('the sweep retry stops a deferred container the gateway cannot adopt', async () => {
    const controls = await deferAdoption();
    resetGatewayProvider({
      kind: 'fixture',
      agentSkills: [],
      sessions: { ensure: async () => Promise.reject(new Error('gateway down')) },
      approvals: { subscribe: async () => {} },
    });

    await retryPendingAdoptions();

    expect(controls.stopped).toEqual(['gateway-adoption-failed']);
    expect(isContainerRunning('sess-1')).toBe(false);
    expect((await getSessionClaim('sess-1'))?.claimed_by).toBeNull();
  });
});

describe('fail-closed finish', () => {
  it('an unreadable fence defers finalization — zero writes — then finishes fenced when the store answers', async () => {
    _setFinishFenceScheduleForTesting([], 250);

    const controls = fakeHandle('sess-1', 'container-adopted');
    snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
    await adoptRunningSessions();
    expect(isContainerRunning('sess-1')).toBe(true);

    const coordination = await import('./db/coordination.js');
    const fenceSpy = vi.spyOn(coordination, 'getSessionClaim').mockRejectedValueOnce(new Error('store down'));
    controls.fireTerminal();
    await vi.waitFor(() => expect(fenceSpy).toHaveBeenCalled());

    // Fail closed while the store is down: still registered, status untouched,
    // claim intact — no durable write happened unfenced.
    expect(isContainerRunning('sess-1')).toBe(true);
    expect((await getSession('sess-1'))?.container_status).toBe('running');
    expect((await getSessionClaim('sess-1'))?.claimed_by).not.toBeNull();

    // The deferred pass finds the store healthy and finalizes, fenced.
    await vi.waitFor(
      () => {
        expect(isContainerRunning('sess-1')).toBe(false);
      },
      { timeout: 3_000 },
    );
    expect((await getSession('sess-1'))?.container_status).toBe('stopped');
    expect((await getSessionClaim('sess-1'))?.claimed_by).toBeNull();
    fenceSpy.mockRestore();
  });
});

it('rejects a late lease after admission closes while ensure is pending', async () => {
  const runner = await import('./container-runner.js');
  let complete!: () => void;
  const release = vi.fn(async () => {});
  const ensure = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      complete = resolve;
    });
    return { contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } }, release };
  });
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: { ensure },
    approvals: { subscribe: async () => {} },
  });
  const controls = fakeHandle('sess-1', 'late-lease');
  snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
  const adopting = adoptRunningSessions();
  await vi.waitFor(() => expect(ensure).toHaveBeenCalled());
  runner.stopGatewaySessionsForUnavailability('bridge lost');
  complete();
  expect((await adopting).adopted).toBe(0);
  expect(release).toHaveBeenCalledWith({ kind: 'host-detached', reason: 'admission-closed' });
  expect(isContainerRunning('sess-1')).toBe(false);
  runner.resumeGatewaySessionAdmission();
});

it('keeps the lease and claim when full session teardown fails, then retries', async () => {
  _setFinishFenceScheduleForTesting([], 10);
  const release = vi.fn(async () => {});
  resetGatewayProvider({
    kind: 'fixture',
    agentSkills: [],
    sessions: {
      ensure: async () => ({
        contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
        release,
      }),
    },
    approvals: { subscribe: async () => {} },
  });
  const controls = fakeHandle('sess-1', 'multi-container');
  const stop = vi.spyOn(controls.handle, 'stop').mockRejectedValue(new Error('daemon unavailable'));
  snapshots.push({ handle: controls.handle, phase: 'running' } as SupervisedSnapshot);
  await adoptRunningSessions();
  controls.fireTerminal();
  await vi.waitFor(() => expect(stop).toHaveBeenCalled());
  expect(release).not.toHaveBeenCalled();
  expect((await getSessionClaim('sess-1'))?.claimed_by).not.toBeNull();
  stop.mockResolvedValue(undefined);
  await vi.waitFor(() => expect(release).toHaveBeenCalledWith({ kind: 'session-ended', reason: 'runtime-ended' }));
  expect(isContainerRunning('sess-1')).toBe(false);
});
