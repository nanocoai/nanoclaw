/**
 * The host sweep's orphan stop: a supervised session whose session row or
 * agent group was deleted is stopped, one whose rows exist (or whose spawn is
 * still in flight) is not, and the runtime is never listed for it.
 */
import fs from 'fs';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import type { SupervisedHandle, SupervisedSnapshot } from './drivers/session-events.js';

const { snapshots, listSessions, prepare } = vi.hoisted(() => {
  const snapshots: SupervisedSnapshot[] = [];
  return { snapshots, listSessions: vi.fn(async () => snapshots), prepare: vi.fn() };
});
vi.mock('./config.js', async () => {
  const actual = await vi.importActual<typeof import('./config.js')>('./config.js');
  const root = '/tmp/nanoclaw-test-orphan-sweep';
  return { ...actual, DATA_DIR: `${root}/data`, GROUPS_DIR: `${root}/groups` };
});
vi.mock('./drivers/index.js', () => {
  const driver = { kind: 'fake', listSessions, prepare, capabilities: () => ({}) };
  return { getSessionDriver: () => driver, isSessionEventsDriver: () => false };
});

import {
  _setFinishFenceScheduleForTesting,
  adoptRunningSessions,
  isContainerRunning,
  killContainer,
  retryPendingAdoptions,
  stopOrphanedSessions,
  wakeContainer,
} from './container-runner.js';
import { dispatch } from './cli/dispatch.js';
import './cli/resources/groups.js';
import { ensureContainerConfig } from './db/container-configs.js';
import * as coordination from './db/coordination.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup, createSession, getDb } from './db/index.js';
import { resetGatewayProvider } from './gateway-providers/index.js';
import type { Session } from './types.js';

function now(): string {
  return new Date().toISOString();
}

function fakeHandle(sessionId: string, start: () => Promise<void> = async () => {}) {
  const terminalCallbacks: Array<(failure?: unknown) => void> = [];
  const stop = vi.fn(async (_reason: string) => {
    for (const callback of terminalCallbacks) callback(undefined);
  });
  const handle = {
    key: { installSlug: 'test-install', agentGroupId: 'ag-1', sessionId },
    name: `nanoclaw-v2-${sessionId}`,
    start,
    stop,
    async status() {
      return { phase: 'running' };
    },
    onTerminal(callback: (failure?: unknown) => void) {
      terminalCallbacks.push(callback);
    },
  } as unknown as SupervisedHandle;
  return { handle, stop };
}

/** Register sess-1 as a supervised runtime through startup adoption. */
async function adopt() {
  const { handle, stop } = fakeHandle('sess-1');
  snapshots.push({ handle, phase: 'running' } as SupervisedSnapshot);
  expect((await adoptRunningSessions()).adopted).toBe(1);
  listSessions.mockClear();
  return stop;
}

function session(id: string): Session {
  return {
    id,
    agent_group_id: 'ag-1',
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'running',
    last_active: now(),
    created_at: now(),
  };
}

beforeEach(async () => {
  snapshots.length = 0;
  listSessions.mockClear();
  prepare.mockReset();
  const db = await initTestDb();
  await runMigrations(db);
  await createAgentGroup({
    id: 'ag-1',
    name: 'Test Agent',
    folder: 'test-agent',
    agent_provider: null,
    created_at: now(),
  });
  await createSession(session('sess-1'));
});

afterEach(async () => {
  if (isContainerRunning('sess-1')) {
    killContainer('sess-1', 'test-teardown');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
  }
  await closeDb();
  fs.rmSync('/tmp/nanoclaw-test-orphan-sweep', { recursive: true, force: true });
});

describe('stopOrphanedSessions', () => {
  it('leaves a session whose rows exist alone', async () => {
    const stop = await adopt();
    expect(await stopOrphanedSessions()).toBe(0);
    expect(stop).not.toHaveBeenCalled();
    expect(isContainerRunning('sess-1')).toBe(true);
  });

  it('stops and unregisters a session whose row was deleted, without listing the runtime', async () => {
    const stop = await adopt();
    await getDb().run('DELETE FROM sessions WHERE id = ?', 'sess-1');
    expect(await stopOrphanedSessions()).toBe(1);
    expect(stop).toHaveBeenCalledWith('orphaned');
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
    expect(listSessions).not.toHaveBeenCalled();
  });

  it('stops the session `ncl groups delete` leaves behind', async () => {
    const stop = await adopt();
    const resp = await dispatch({ id: 'req-del', command: 'groups-delete', args: { id: 'ag-1' } }, { caller: 'host' });
    expect(resp.ok).toBe(true);
    expect(await stopOrphanedSessions()).toBe(1);
    expect(stop).toHaveBeenCalledWith('orphaned');
  });

  it('stops a session whose agent group is gone while its session row remains', async () => {
    const stop = await adopt();
    await getDb().run('PRAGMA foreign_keys = OFF');
    await getDb().run('DELETE FROM agent_groups WHERE id = ?', 'ag-1');
    expect(await stopOrphanedSessions()).toBe(1);
    expect(stop).toHaveBeenCalledWith('orphaned');
  });

  it('asks nothing of the runtime when this process supervises nothing', async () => {
    expect(await stopOrphanedSessions()).toBe(0);
    expect(listSessions).not.toHaveBeenCalled();
  });
});

describe('a delete that lands mid-spawn', () => {
  it('leaves a spawn mid-start alone, then stops it on the next tick', async () => {
    await ensureContainerConfig('ag-1');
    let started!: () => void;
    const startGate = new Promise<void>((resolve) => {
      started = resolve;
    });
    const { handle, stop } = fakeHandle('sess-1', () => startGate);
    prepare.mockResolvedValue(handle);

    const spawning = wakeContainer(session('sess-1'));
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(true));
    await getDb().run('DELETE FROM sessions WHERE id = ?', 'sess-1');
    expect(await stopOrphanedSessions()).toBe(0);
    expect(stop).not.toHaveBeenCalled();

    started();
    expect(await spawning).toBe(true);
    expect(await stopOrphanedSessions()).toBe(1);
    expect(stop).toHaveBeenCalledWith('orphaned');
  });
});

describe('a restart skipped at startup', () => {
  const intent = async () => (await coordination.getSessionClaim('sess-1'))?.stop_intent;

  beforeEach(async () => {
    await ensureContainerConfig('ag-1');
    await coordination.setStopIntent('sess-1', 'respawn_after_stop', now());
    vi.spyOn(coordination, 'tryClaimSession').mockRejectedValueOnce(new Error('store down'));
    snapshots.push({ handle: fakeHandle('sess-1').handle, phase: 'running' } as SupervisedSnapshot);
    expect((await adoptRunningSessions()).adopted).toBe(0);

    // The old container ends by itself.
    snapshots.length = 0;
  });

  it('does not kill the fresh container a wake has started since', async () => {
    const { handle, stop } = fakeHandle('sess-1');
    prepare.mockResolvedValue(handle);
    expect(await wakeContainer(session('sess-1'))).toBe(true);
    await retryPendingAdoptions();

    expect(stop).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(await intent()).toBeNull();
  });

  it('is cleared by the next sweep when the first try fails, without another restart', async () => {
    const { handle, stop } = fakeHandle('sess-1');
    prepare.mockResolvedValue(handle);
    expect(await wakeContainer(session('sess-1'))).toBe(true);
    vi.spyOn(coordination, 'setStopIntent').mockRejectedValueOnce(new Error('store down'));
    await retryPendingAdoptions();
    expect(await intent()).toBe('respawn_after_stop');
    await retryPendingAdoptions();
    expect(await intent()).toBeNull();
    expect(stop).not.toHaveBeenCalled();
    expect(prepare).toHaveBeenCalledTimes(1);
  });

  it('is kept until the fresh container has started, and carried out if it does not', async () => {
    let fail!: (err: Error) => void;
    const failing = fakeHandle('sess-1').handle;
    const start = vi.spyOn(failing, 'start').mockReturnValue(new Promise((_resolve, reject) => (fail = reject)));
    prepare.mockResolvedValue(failing);
    const waking = wakeContainer(session('sess-1'));
    await vi.waitFor(() => expect(start).toHaveBeenCalled());
    await retryPendingAdoptions();
    expect(await intent()).toBe('respawn_after_stop');

    fail(new Error('no memory'));
    expect(await waking).toBe(false);
    prepare.mockResolvedValue(fakeHandle('sess-1').handle);
    await retryPendingAdoptions();
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(await intent()).toBeNull();
  });
});

describe('a survivor whose gateway is unavailable when a wake adopts it', () => {
  const unavailable = () =>
    resetGatewayProvider({
      kind: 'fixture',
      agentSkills: [],
      sessions: {
        ensure: async ({ disposition }) => ({
          contribution: { networkAccess: { endpoint: 'localhost', target: { kind: 'host' as const } } },
          release: async () => {},
          onUnavailable: (report: (reason: string) => void) => {
            if (disposition === 'adopt') report('gone');
          },
        }),
      },
      approvals: { subscribe: async () => {} },
    });

  async function defer() {
    await ensureContainerConfig('ag-1');
    vi.spyOn(coordination, 'tryClaimSession').mockRejectedValueOnce(new Error('store down'));
    const old = fakeHandle('sess-1');
    snapshots.push({ handle: old.handle, phase: 'running' } as SupervisedSnapshot);
    expect((await adoptRunningSessions()).adopted).toBe(0);
    unavailable();
    prepare.mockResolvedValue(fakeHandle('sess-1').handle);
    return old;
  }

  it('gets no second container while its stop is failing', async () => {
    const old = await defer();
    const works = old.stop.getMockImplementation()!;
    _setFinishFenceScheduleForTesting([], 10);
    old.stop.mockRejectedValue(new Error('daemon unavailable'));
    expect(await wakeContainer(session('sess-1'))).toBe(false);
    expect(old.stop).toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    old.stop.mockImplementation(works);
    await vi.waitFor(() => expect(isContainerRunning('sess-1')).toBe(false));
    _setFinishFenceScheduleForTesting();
  });

  it('is replaced once it has stopped, and the deferred restart is then done', async () => {
    await coordination.setStopIntent('sess-1', 'respawn_after_stop', now());
    const old = await defer();
    expect(await wakeContainer(session('sess-1'))).toBe(true);
    expect(old.stop).toHaveBeenCalled();
    await retryPendingAdoptions();
    expect((await coordination.getSessionClaim('sess-1'))?.stop_intent).toBeNull();
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});
