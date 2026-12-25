/**
 * Regression test for #2525 — `ncl groups delete` must cascade dependent
 * rows in FK order so the final `DELETE FROM agent_groups` succeeds even
 * when the group has sessions, destinations, approvals, role grants, etc.
 *
 * The bug pre-fix: the generic single-table DELETE handler ran a bare
 * `DELETE FROM agent_groups WHERE id = ?` which always failed with a
 * `SQLITE_CONSTRAINT_FOREIGNKEY` when anything pointed at the group.
 *
 * The approval handler in `dispatch.ts` re-enters `dispatch()` with
 * `caller: 'host'` after admin approval, so the test invokes dispatch
 * with the host caller — same code path a real approval would take.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';

vi.mock('../../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
  buildAgentGroupImage: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../container-restart.js', () => ({
  restartAgentGroupContainers: vi.fn().mockResolvedValue(0),
}));

vi.mock('../../config.js', async () => {
  const actual = await vi.importActual('../../config.js');
  return { ...actual, DATA_DIR: '/tmp/nanoclaw-test-cli-groups' };
});

const TEST_DIR = '/tmp/nanoclaw-test-cli-groups';

import { GROUPS_DIR } from '../../config.js';
import { initTestDb, closeDb, runMigrations, createAgentGroup, getDb } from '../../db/index.js';
import { createSession } from '../../db/sessions.js';
import { inboundDbPath } from '../../mailbox/sqlite/paths.js';
import { initSessionFolder } from '../../session-manager.js';
import { dispatch } from '../dispatch.js';
import { projectDestinationsToSessions } from './destinations.js';
import { ensureContainerConfig, getContainerConfig } from '../../db/container-configs.js';
import { restartAgentGroupContainers } from '../../container-restart.js';
import { configFromDb } from '../../container-config.js';
import type { ContainerConfig } from '../../container-config.js';
import { getSessionDriver, mountPolicy, resetSessionDriver } from '../../drivers/index.js';
// Side-effect import: registers the `groups-*` commands (including delete).
import './groups.js';
// Side-effect import: registers Claude's host contract (the `--speed` vocabulary source).
import '../../provider-contracts/index.js';
import {
  PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  registerProviderHostContract,
} from '../../provider-contracts/registry.js';

/** A provider whose only speed tier is one Claude never declared. */
const TURBO_PROVIDER = 'turbo-test-provider';
registerProviderHostContract(TURBO_PROVIDER, {
  seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  projectDocument: { fileName: 'AGENTS.md', containerPath: '/workspace/agent/AGENTS.md', mountClass: 'group-state' },
  stateVolumes: [],
  skillBackings: [],
  skillViews: [],
  files: [],
  inference: { speedTiers: ['turbo'] },
});
/** A provider with a host contract but no inference declaration. */
const TIERLESS_PROVIDER = 'tierless-test-provider';
registerProviderHostContract(TIERLESS_PROVIDER, {
  seamVersion: PROVIDER_HOST_CONTRACT_SEAM_VERSION,
  projectDocument: { fileName: 'AGENTS.md', containerPath: '/workspace/agent/AGENTS.md', mountClass: 'group-state' },
  stateVolumes: [],
  skillBackings: [],
  skillViews: [],
  files: [],
});

function now(): string {
  return new Date().toISOString();
}

function errorMessage(res: Awaited<ReturnType<typeof dispatch>>): string | undefined {
  return res.ok ? undefined : res.error.message;
}

async function count(sql: string, ...params: unknown[]): Promise<number> {
  return (await getDb().get<{ c: number }>(sql, ...params))!.c;
}

async function createGroupWithSession(groupId: string, sessionId: string): Promise<void> {
  await createAgentGroup({ id: groupId, name: groupId, folder: groupId, agent_provider: null, created_at: now() });
  await createSession({
    id: sessionId,
    agent_group_id: groupId,
    messaging_group_id: null,
    thread_id: null,
    agent_provider: null,
    status: 'active',
    container_status: 'stopped',
    last_active: null,
    created_at: now(),
  });
}

describe('groups CLI delete cascades dependent rows (#2525)', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });

    const db = await initTestDb();
    await runMigrations(db);
  });

  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('waits for host-side group restarts and returns their resolved count', async () => {
    vi.mocked(restartAgentGroupContainers).mockResolvedValueOnce(3);

    const response = await dispatch(
      { id: 'req-restart', command: 'groups-restart', args: { id: 'ag-restart' } },
      { caller: 'host' },
    );

    expect(response).toEqual({ id: 'req-restart', ok: true, data: { restarted: 3, rebuilt: false } });
  });

  it('deletes a group with sessions, destinations, approvals, members, roles, and wirings', async () => {
    const GID = 'ag-victim';
    const SID = 'sess-victim-1';
    const MGID = 'mg-1';
    const UID = 'tg:42';

    await createAgentGroup({ id: GID, name: 'victim', folder: 'victim', agent_provider: null, created_at: now() });
    await createSession({
      id: SID,
      agent_group_id: GID,
      messaging_group_id: null,
      thread_id: null,
      agent_provider: null,
      status: 'active',
      container_status: 'stopped',
      last_active: null,
      created_at: now(),
    });

    const db = getDb();

    // Direct inserts for the dependent tables. Keeps the fixture minimal —
    // we only need rows that establish FK relationships, not full domain
    // entities.
    await db.run(
      `INSERT INTO users (id, kind, display_name, created_at) VALUES (?, 'telegram', 'someone', ?)`,
      UID,
      now(),
    );
    await db.run(
      `INSERT INTO messaging_groups (id, channel_type, platform_id, instance, name, is_group, unknown_sender_policy, created_at)
       VALUES (?, 'telegram', 'tg-1', 'telegram', 'chat', 1, 'strict', ?)`,
      MGID,
      now(),
    );

    await db.run(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, 'chan', 'channel', ?, ?)`,
      GID,
      MGID,
      now(),
    );

    await db.run(
      `INSERT INTO pending_questions (question_id, session_id, message_out_id, title, options_json, created_at)
       VALUES (?, ?, 'mout-1', 'q', '[]', ?)`,
      'q-1',
      SID,
      now(),
    );

    await db.run(
      `INSERT INTO pending_approvals (approval_id, session_id, request_id, action, payload, created_at, agent_group_id, status, title, options_json)
       VALUES (?, ?, 'req-1', 'cli_command', '{}', ?, ?, 'pending', '', '[]')`,
      'pa-1',
      SID,
      now(),
      GID,
    );

    await db.run(
      `INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, sender_name, original_message, approver_user_id, created_at)
       VALUES ('psa-1', ?, ?, 'tg:99', 'them', '{}', ?, ?)`,
      MGID,
      GID,
      UID,
      now(),
    );

    await db.run(
      `INSERT INTO pending_channel_approvals (messaging_group_id, agent_group_id, original_message, approver_user_id, created_at)
       VALUES (?, ?, '{}', ?, ?)`,
      MGID,
      GID,
      UID,
      now(),
    );

    await db.run(
      `INSERT INTO messaging_group_agents (id, messaging_group_id, agent_group_id, engage_mode, sender_scope, ignored_message_policy, session_mode, priority, created_at)
       VALUES ('mga-1', ?, ?, 'mention', 'all', 'drop', 'shared', 0, ?)`,
      MGID,
      GID,
      now(),
    );

    await db.run(
      `INSERT INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (?, ?, NULL, ?)`,
      UID,
      GID,
      now(),
    );

    await db.run(
      `INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, 'admin', ?, NULL, ?)`,
      UID,
      GID,
      now(),
    );

    // Container config row exercises the ON DELETE CASCADE on container_configs.
    await db.run(
      `INSERT INTO container_configs
         (agent_group_id, provider, model, effort, image_tag, assistant_name, max_messages_per_prompt,
          skills, mcp_servers, packages_apt, packages_npm, additional_mounts, cli_scope, updated_at)
       VALUES (?, NULL, NULL, NULL, NULL, NULL, NULL, '"all"', '{}', '[]', '[]', '[]', 'group', ?)`,
      GID,
      now(),
    );

    const resp = await dispatch({ id: 'req-del', command: 'groups-delete', args: { id: GID } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    const data = (resp as { ok: true; data: { deleted: string; removed: Record<string, number> } }).data;
    expect(data.deleted).toBe(GID);
    expect(data.removed).toMatchObject({
      sessions: 1,
      pending_questions: 1,
      pending_approvals: 1,
      agent_destinations_owned: 1,
      agent_destinations_pointing: 0,
      pending_sender_approvals: 1,
      pending_channel_approvals: 1,
      messaging_group_agents: 1,
      agent_group_members: 1,
      user_roles: 1,
      container_configs: 1,
    });

    // The group and every dependent row must be gone.
    expect(await count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM pending_questions WHERE session_id = ?', SID)).toBe(0);
    expect(
      await count('SELECT COUNT(*) AS c FROM pending_approvals WHERE agent_group_id = ? OR session_id = ?', GID, SID),
    ).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM agent_destinations WHERE agent_group_id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM pending_sender_approvals WHERE agent_group_id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM pending_channel_approvals WHERE agent_group_id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM messaging_group_agents WHERE agent_group_id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM agent_group_members WHERE agent_group_id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM user_roles WHERE agent_group_id = ?', GID)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM container_configs WHERE agent_group_id = ?', GID)).toBe(0);

    // Unrelated tables untouched.
    expect(await count('SELECT COUNT(*) AS c FROM users WHERE id = ?', UID)).toBe(1);
    expect(await count('SELECT COUNT(*) AS c FROM messaging_groups WHERE id = ?', MGID)).toBe(1);
  });

  it('removes polymorphic agent_destinations that point at the deleted group', async () => {
    const A = 'ag-a';
    const B = 'ag-b';
    await createAgentGroup({ id: A, name: 'a', folder: 'a', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: B, name: 'b', folder: 'b', agent_provider: null, created_at: now() });

    const db = getDb();

    // B has a destination pointing at A. target_id is polymorphic — no FK
    // constraint enforces it, so without explicit cleanup the row would
    // dangle after A is deleted.
    await db.run(
      `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
       VALUES (?, 'sibling', 'agent', ?, ?)`,
      B,
      A,
      now(),
    );

    const resp = await dispatch({ id: 'req-del-a', command: 'groups-delete', args: { id: A } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    const data = (resp as { ok: true; data: { removed: Record<string, number> } }).data;
    expect(data.removed.agent_destinations_pointing).toBe(1);

    // A is gone, B remains, and B's stale destination is cleaned up.
    expect(await count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', A)).toBe(0);
    expect(await count('SELECT COUNT(*) AS c FROM agent_groups WHERE id = ?', B)).toBe(1);
    expect(await count('SELECT COUNT(*) AS c FROM agent_destinations WHERE agent_group_id = ?', B)).toBe(0);
  });

  it("clears the host-coordination rows of the group's sessions and leaves another group's alone", async () => {
    const coordinationRows = async (sessionId: string) => ({
      session_claims: await count('SELECT COUNT(*) AS c FROM session_claims WHERE session_id = ?', sessionId),
      delivery_attempts: await count('SELECT COUNT(*) AS c FROM delivery_attempts WHERE session_id = ?', sessionId),
      wake_signals: await count('SELECT COUNT(*) AS c FROM wake_signals WHERE session_id = ?', sessionId),
    });
    const db = getDb();
    // No FK on these tables (migration 024), so nothing stops them outliving their session.
    for (const [groupId, sessionId] of [
      ['ag-victim', 'sess-victim'],
      ['ag-other', 'sess-other'],
    ]) {
      await createGroupWithSession(groupId, sessionId);
      await db.run(
        `INSERT INTO session_claims (session_id, incarnation, updated_at) VALUES (?, 1, ?)`,
        sessionId,
        now(),
      );
      await db.run(
        `INSERT INTO delivery_attempts (message_id, session_id, attempts) VALUES (?, ?, 1)`,
        `out-${sessionId}`,
        sessionId,
      );
      await db.run(
        `INSERT INTO wake_signals (id, session_id, reason, created_at) VALUES (?, ?, 'mail', ?)`,
        `wake-${sessionId}`,
        sessionId,
        now(),
      );
    }

    const resp = await dispatch(
      { id: 'req-del-coord', command: 'groups-delete', args: { id: 'ag-victim' } },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(true);
    const data = (resp as { ok: true; data: { removed: Record<string, number> } }).data;
    expect(data.removed).toMatchObject({ sessions: 1, session_claims: 1, delivery_attempts: 1, wake_signals: 1 });
    expect(await coordinationRows('sess-victim')).toEqual({ session_claims: 0, delivery_attempts: 0, wake_signals: 0 });
    expect(await coordinationRows('sess-other')).toEqual({ session_claims: 1, delivery_attempts: 1, wake_signals: 1 });
    expect(await count('SELECT COUNT(*) AS c FROM sessions WHERE agent_group_id = ?', 'ag-other')).toBe(1);
  });

  it("drops the deleted group from a surviving agent's inbound.db destinations", async () => {
    const A = 'ag-a';
    const B = 'ag-b';
    const C = 'ag-c';
    await createAgentGroup({ id: A, name: 'a', folder: 'a', agent_provider: null, created_at: now() });
    await createAgentGroup({ id: C, name: 'c', folder: 'c', agent_provider: null, created_at: now() });
    await createGroupWithSession(B, 'sess-b');
    for (const [localName, target] of [
      ['to-a', A],
      ['to-c', C],
    ]) {
      await getDb().run(
        `INSERT INTO agent_destinations (agent_group_id, local_name, target_type, target_id, created_at)
         VALUES (?, ?, 'agent', ?, ?)`,
        B,
        localName,
        target,
        now(),
      );
    }
    const projected = () => {
      const inbound = new Database(inboundDbPath(B, 'sess-b'), { readonly: true });
      const names = (
        inbound.prepare('SELECT name FROM destinations ORDER BY name').all() as Array<{ name: string }>
      ).map((row) => row.name);
      inbound.close();
      return names;
    };
    initSessionFolder(B, 'sess-b');
    await projectDestinationsToSessions(B);
    expect(projected()).toEqual(['to-a', 'to-c']);

    const resp = await dispatch({ id: 'req-del-proj', command: 'groups-delete', args: { id: A } }, { caller: 'host' });

    expect(resp.ok).toBe(true);
    expect(projected()).toEqual(['to-c']);
  });

  it('returns a handler error for an unknown group id', async () => {
    const resp = await dispatch(
      { id: 'req-missing', command: 'groups-delete', args: { id: 'ag-does-not-exist' } },
      { caller: 'host' },
    );

    expect(resp.ok).toBe(false);
    expect((resp as { ok: false; error: { code: string; message: string } }).error.code).toBe('handler-error');
    expect((resp as { ok: false; error: { code: string; message: string } }).error.message).toMatch(/not found/i);
  });
});

describe('groups config (host-only)', () => {
  beforeEach(async () => {
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
    fs.mkdirSync(TEST_DIR, { recursive: true });
    await runMigrations(await initTestDb());
  });
  afterEach(async () => {
    await closeDb();
    if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true });
  });

  it('adds a mount idempotently and removes it (host caller)', async () => {
    const GID = 'ag-mount';
    await createAgentGroup({ id: GID, name: 'm', folder: 'm', agent_provider: null, created_at: now() });
    await ensureContainerConfig(GID);
    const args = { id: GID, host: '/data/.gmail-mcp', container: '/home/node/.gmail-mcp', ro: true };

    const add = await dispatch({ id: 'r1', command: 'groups-config-add-mount', args }, { caller: 'host' });
    expect(add.ok).toBe(true);
    expect(JSON.parse((await getContainerConfig(GID))!.additional_mounts)).toEqual([
      { hostPath: '/data/.gmail-mcp', containerPath: '/home/node/.gmail-mcp', readonly: true },
    ]);

    // idempotent: a second add does not duplicate
    await dispatch({ id: 'r2', command: 'groups-config-add-mount', args }, { caller: 'host' });
    expect(JSON.parse((await getContainerConfig(GID))!.additional_mounts)).toHaveLength(1);

    const rm = await dispatch(
      {
        id: 'r3',
        command: 'groups-config-remove-mount',
        args: { id: GID, host: '/data/.gmail-mcp', container: '/home/node/.gmail-mcp' },
      },
      { caller: 'host' },
    );
    expect(rm.ok).toBe(true);
    expect(JSON.parse((await getContainerConfig(GID))!.additional_mounts)).toEqual([]);
  });

  // Stored, these would make the driver refuse every start of the group. A copy
  // is fine advice for install content, never for keys and certificates.
  it.each([
    ['the runner source', () => path.join(process.cwd(), 'container', 'agent-runner', 'src'), 'install-surface', true],
    ['the base instructions', () => path.join(process.cwd(), 'container', 'CLAUDE.md'), 'install-surface', true],
    ["the group's stamped plugins", () => path.join(GROUPS_DIR, 'p', 'plugins'), 'install-surface', true],
    ['the session materials', () => mountPolicy().materialsRoot, 'identity-material', false],
    ['the gateway trust root', () => mountPolicy().gatewayTrustRoot, 'gateway-trust', false],
  ])('refuses to add a mount of %s, naming why', async (_label, host, reserved, advisesCopy) => {
    const GID = 'ag-mount-protected';
    await createAgentGroup({ id: GID, name: 'p', folder: 'p', agent_provider: null, created_at: now() });
    await ensureContainerConfig(GID);
    const resp = await dispatch(
      { id: 'r-protected', command: 'groups-config-add-mount', args: { id: GID, host: host(), container: 'x' } },
      { caller: 'host' },
    );
    expect(resp.ok).toBe(false);
    const message = (resp as { ok: false; error: { message: string } }).error.message;
    expect(message).toContain(reserved);
    expect(/cop(y|ies)/i.test(message)).toBe(advisesCopy);
    expect(JSON.parse((await getContainerConfig(GID))!.additional_mounts)).toEqual([]);
  });

  // The running driver checks every start against the policy it was built
  // with; a later `.env` edit only applies on restart. add-mount must agree.
  it('judges a path by the policy the running driver enforces, not a later .env edit', async () => {
    const KEY = 'NANOCLAW_SESSION_MATERIAL_ROOT';
    const saved = process.env[KEY];
    const atStart = path.join(TEST_DIR, 'materials-at-start');
    const edited = path.join(TEST_DIR, 'materials-edited');
    const GID = 'ag-mount-snapshot';
    await createAgentGroup({ id: GID, name: 's', folder: 's', agent_provider: null, created_at: now() });
    await ensureContainerConfig(GID);
    const add = (host: string) =>
      dispatch(
        { id: `r-${host}`, command: 'groups-config-add-mount', args: { id: GID, host, container: 'x' } },
        { caller: 'host' },
      );
    try {
      process.env[KEY] = atStart;
      resetSessionDriver();
      getSessionDriver();
      process.env[KEY] = edited;

      expect((await add(atStart)).ok).toBe(false);
      expect((await add(edited)).ok).toBe(true);
    } finally {
      if (saved === undefined) delete process.env[KEY];
      else process.env[KEY] = saved;
      resetSessionDriver();
    }
  });

  // Regression tests for #3690 — `--ro` was the only flag, so it produced either
  // `readonly: true` or (when omitted) no key at all. `validateMount` treats an
  // absent key exactly like `readonly: true`, which made `--ro` a no-op and left
  // no sanctioned way to create a read-write mount. `--rw` is the opt-in; the
  // conservative default is unchanged.
  describe('add-mount readonly flags (#3690)', () => {
    const GID = 'ag-mount-rw';
    const mountsOf = async () => JSON.parse((await getContainerConfig(GID))!.additional_mounts);
    const addMount = (id: string, extra: Record<string, unknown>) =>
      dispatch(
        {
          id,
          command: 'groups-config-add-mount',
          args: { id: GID, host: '/data/shared', container: 'shared', ...extra },
        },
        { caller: 'host' },
      );

    beforeEach(async () => {
      await createAgentGroup({ id: GID, name: 'mrw', folder: 'mrw', agent_provider: null, created_at: now() });
      await ensureContainerConfig(GID);
    });

    it('--rw stores readonly: false, the only value mount-security reads as a read-write request', async () => {
      const res = await addMount('rw-1', { rw: true });
      expect(res.ok).toBe(true);
      expect(await mountsOf()).toEqual([{ hostPath: '/data/shared', containerPath: 'shared', readonly: false }]);
    });

    it('with neither flag stores no readonly key — the conservative default, unchanged', async () => {
      const res = await addMount('def-1', {});
      expect(res.ok).toBe(true);
      const mounts = await mountsOf();
      expect(mounts).toEqual([{ hostPath: '/data/shared', containerPath: 'shared' }]);
      expect('readonly' in mounts[0]).toBe(false);
    });

    it('--ro stores readonly: true', async () => {
      const res = await addMount('ro-1', { ro: true });
      expect(res.ok).toBe(true);
      expect(await mountsOf()).toEqual([{ hostPath: '/data/shared', containerPath: 'shared', readonly: true }]);
    });

    it('flips an existing mount to read-write instead of silently doing nothing', async () => {
      // The likeliest first use of --rw: a mount added read-only that now needs
      // writes. The dedupe used to skip the write and still report success, so the
      // operator restarted and got a still-read-only mount with nothing to say why.
      expect((await addMount('flip-1', {})).ok).toBe(true);
      expect((await mountsOf())[0].readonly).toBeUndefined();

      const res = await addMount('flip-2', { rw: true });
      expect(res.ok).toBe(true);
      const mounts = await mountsOf();
      expect(mounts).toHaveLength(1);
      expect(mounts[0].readonly).toBe(false);
    });

    it('rejects --ro together with --rw and writes nothing', async () => {
      const res = await addMount('both-1', { ro: true, rw: true });
      expect(res.ok).toBe(false);
      expect(errorMessage(res)).toBe('--ro (or --readonly) and --rw are mutually exclusive');
      expect(await mountsOf()).toEqual([]);
    });

    it('a re-add without a flag resets a read-write mount to the read-only default and reports updated', async () => {
      const first = await addMount('down-1', { rw: true });
      expect(first.ok && 'added' in (first.data as object)).toBe(true);

      const res = await addMount('down-2', {});
      expect(res.ok).toBe(true);
      expect(res.ok && 'updated' in (res.data as object)).toBe(true);
      expect(await mountsOf()).toEqual([{ hostPath: '/data/shared', containerPath: 'shared' }]);
    });

    // The argv parser turns `--ro yes` into the string "yes"; a loose truthy
    // check let `--ro yes --rw` slip past the conflict check and store read-write.
    it.each([
      ['--ro yes --rw', { ro: 'yes', rw: true }],
      ['--rw yes', { rw: 'yes' }],
    ])('rejects a non-boolean value (%s) and writes nothing', async (_label, extra) => {
      const res = await addMount('strict-1', extra);
      expect(res.ok).toBe(false);
      expect(errorMessage(res)).toMatch(/is a flag; pass it on its own/);
      expect(await mountsOf()).toEqual([]);
    });

    // `--readonly false` used to store read-only (the string "false" was truthy).
    // Only --rw may request write, so it must still not grant it.
    it('--readonly false does not request read-write', async () => {
      expect((await addMount('legacy-1', { readonly: 'false' })).ok).toBe(true);
      expect(await mountsOf()).toEqual([{ hostPath: '/data/shared', containerPath: 'shared' }]);
    });

    it('an unchanged re-add writes nothing and reports unchanged', async () => {
      expect((await addMount('same-1', { rw: true })).ok).toBe(true);
      await getDb().run(
        `UPDATE container_configs SET updated_at = '2000-01-01T00:00:00.000Z' WHERE agent_group_id = ?`,
        GID,
      );
      const res = await addMount('same-2', { rw: true });
      expect(res.ok && res.data).toMatchObject({
        unchanged: { hostPath: '/data/shared', containerPath: 'shared', readonly: false },
        note: expect.stringContaining('allowReadWrite'),
      });
      expect(JSON.stringify(res)).not.toContain('restart');
      expect((await getContainerConfig(GID))!.updated_at).toBe('2000-01-01T00:00:00.000Z');
    });

    it('treats an absent readonly key and --ro as the same mode on re-add', async () => {
      expect((await addMount('implicit-1', {})).ok).toBe(true);
      await getDb().run(
        `UPDATE container_configs SET updated_at = '2000-01-01T00:00:00.000Z' WHERE agent_group_id = ?`,
        GID,
      );
      const res = await addMount('implicit-2', { ro: true });
      expect(res.ok && res.data).toEqual({ unchanged: { hostPath: '/data/shared', containerPath: 'shared' } });
      expect((await getContainerConfig(GID))!.updated_at).toBe('2000-01-01T00:00:00.000Z');
    });

    it('validates every alias even when another one is valid', async () => {
      const res = await addMount('alias-1', { ro: true, readonly: 'yes' });
      expect(res.ok).toBe(false);
      expect(await mountsOf()).toEqual([]);
    });

    it('accepts the boolean spellings other CLI flags accept', async () => {
      expect((await addMount('spell-1', { rw: 'true' })).ok).toBe(true);
      expect((await mountsOf())[0].readonly).toBe(false);
      expect((await addMount('spell-2', { ro: '1' })).ok).toBe(true);
      expect((await mountsOf())[0].readonly).toBe(true);
    });
  });

  it('requires correctly cased names for new group timezone overrides', async () => {
    const id = 'group-tz';
    await createGroupWithSession(id, 'session-tz');
    await ensureContainerConfig(id);
    const update = (timezone: string) =>
      dispatch({ id: 'tz', command: 'groups-config-update', args: { id, timezone } }, { caller: 'host' });
    expect((await update('Asia/Kolkata')).ok).toBe(true);
    for (const tz of ['asia/kolkata', 'america/new_york', '+02:00']) {
      expect(errorMessage(await update(tz))).toContain('invalid --timezone');
    }
    expect((await getContainerConfig(id))?.timezone).toBe('Asia/Kolkata');
  });

  describe("--speed validates against the tiers the group's provider declares", () => {
    const GID = 'ag-speed';
    const speedOf = async (): Promise<string | null> => (await getContainerConfig(GID))!.speed;
    const setSpeed = (speed: string, extra: Record<string, unknown> = {}) =>
      dispatch(
        { id: `speed-${speed}`, command: 'groups-config-update', args: { id: GID, speed, ...extra } },
        { caller: 'host' },
      );

    beforeEach(async () => {
      await createAgentGroup({ id: GID, name: 's', folder: 's', agent_provider: null, created_at: now() });
      await ensureContainerConfig(GID);
    });

    it('accepts each tier Claude declares for a group on the default provider', async () => {
      for (const speed of ['standard', 'fast']) {
        expect((await setSpeed(speed)).ok).toBe(true);
        expect(await speedOf()).toBe(speed);
      }
    });

    it('rejects an undeclared tier, names the provider and its tiers, and writes nothing', async () => {
      await setSpeed('fast');
      const rejected = await setSpeed('turbo');
      expect(rejected.ok).toBe(false);
      expect(errorMessage(rejected)).toBe(
        '--speed "turbo" is not a speed tier of provider "claude" (declared: standard, fast)',
      );
      expect(await speedOf()).toBe('fast');
    });

    it('clears to NULL on "" for any provider', async () => {
      await setSpeed('fast');
      expect((await setSpeed('')).ok).toBe(true);
      expect(await speedOf()).toBeNull();

      await dispatch(
        { id: 'p', command: 'groups-config-update', args: { id: GID, provider: TIERLESS_PROVIDER } },
        { caller: 'host' },
      );
      expect((await setSpeed('')).ok).toBe(true);
      expect(await speedOf()).toBeNull();
    });

    it('rejects every non-empty value for a provider with no host contract', async () => {
      await dispatch(
        { id: 'p', command: 'groups-config-update', args: { id: GID, provider: 'no-such-provider' } },
        { caller: 'host' },
      );
      for (const speed of ['standard', 'fast', 'turbo']) {
        const rejected = await setSpeed(speed);
        expect(rejected.ok).toBe(false);
        expect(errorMessage(rejected)).toBe(
          'provider "no-such-provider" declares no speed tiers; --speed accepts only "" (clear)',
        );
      }
      expect(await speedOf()).toBeNull();
    });

    it('rejects every non-empty value for a provider whose contract declares no inference', async () => {
      await dispatch(
        { id: 'p', command: 'groups-config-update', args: { id: GID, provider: TIERLESS_PROVIDER } },
        { caller: 'host' },
      );
      const rejected = await setSpeed('fast');
      expect(rejected.ok).toBe(false);
      expect(errorMessage(rejected)).toBe(
        `provider "${TIERLESS_PROVIDER}" declares no speed tiers; --speed accepts only "" (clear)`,
      );
      expect(await speedOf()).toBeNull();
    });

    it('validates --provider X --speed Y against X and passes a provider-specific tier through to container.json', async () => {
      // Claude does not know `turbo`, so the new provider must be the one consulted.
      const switched = await setSpeed('turbo', { provider: TURBO_PROVIDER });
      expect(switched.ok).toBe(true);
      const row = (await getContainerConfig(GID))!;
      expect(row.provider).toBe(TURBO_PROVIDER);
      expect(row.speed).toBe('turbo');

      // Stored → materialized: the tier lands in container.json verbatim, and
      // the legacy `fastMode` mirror is written only for `fast`.
      const group = { id: GID, name: 's', folder: 's', agent_provider: null, created_at: now() };
      const materialized = JSON.parse(JSON.stringify(configFromDb(row, group))) as ContainerConfig;
      expect(materialized.speed).toBe('turbo');
      expect(Object.keys(materialized)).not.toContain('fastMode');

      // And the other direction: switching to Claude in the same command re-validates against Claude.
      const back = await setSpeed('turbo', { provider: 'claude' });
      expect(back.ok).toBe(false);
      expect(errorMessage(back)).toBe(
        '--speed "turbo" is not a speed tier of provider "claude" (declared: standard, fast)',
      );
      expect((await getContainerConfig(GID))!.provider).toBe(TURBO_PROVIDER);
      expect(await speedOf()).toBe('turbo');
    });
  });

  describe('groups-config-add-package', () => {
    const GID = 'ag-pkg';
    const addPkg = (args: Record<string, unknown>) =>
      dispatch({ id: 'pkg-add', command: 'groups-config-add-package', args: { id: GID, ...args } }, { caller: 'host' });
    const removePkg = (args: Record<string, unknown>) =>
      dispatch(
        { id: 'pkg-remove', command: 'groups-config-remove-package', args: { id: GID, ...args } },
        { caller: 'host' },
      );

    beforeEach(async () => {
      await createAgentGroup({ id: GID, name: 'p', folder: 'p', agent_provider: null, created_at: now() });
      await ensureContainerConfig(GID);
    });

    it('accepts valid apt and npm package names including scoped npm packages', async () => {
      for (const apt of ['curl', 'g++', 'python3.11-dev']) {
        expect((await addPkg({ apt })).ok).toBe(true);
      }
      for (const npm of ['lodash', '@scope/pkg-name']) {
        expect((await addPkg({ npm })).ok).toBe(true);
      }

      const row = (await getContainerConfig(GID))!;
      expect(JSON.parse(row.packages_apt)).toEqual(['curl', 'g++', 'python3.11-dev']);
      expect(JSON.parse(row.packages_npm)).toEqual(['lodash', '@scope/pkg-name']);
    });

    it.each(['curl\nRUN id', "pkg'", 'curl wget', 'curl;id', 'curl&&id', '--flag', '', true, 123])(
      'rejects invalid apt package %j without modifying stored packages',
      async (apt) => {
        await addPkg({ apt: 'curl' });
        const res = await addPkg({ apt });
        expect(res.ok).toBe(false);
        expect(errorMessage(res)).toContain('invalid apt package name');

        const row = (await getContainerConfig(GID))!;
        expect(JSON.parse(row.packages_apt)).toEqual(['curl']);
        expect(JSON.parse(row.packages_npm)).toEqual([]);
      },
    );

    it.each([
      'lodash\nRUN id',
      "pkg'",
      'lodash chalk',
      'lodash;id',
      'lodash&&id',
      '@scope/pkg@1.0.0',
      '@/pkg',
      '',
      true,
      123,
    ])('rejects invalid npm package %j without modifying stored packages', async (npm) => {
      await addPkg({ npm: 'lodash' });
      const res = await addPkg({ npm });
      expect(res.ok).toBe(false);
      expect(errorMessage(res)).toContain('invalid npm package name');

      const row = (await getContainerConfig(GID))!;
      expect(JSON.parse(row.packages_apt)).toEqual([]);
      expect(JSON.parse(row.packages_npm)).toEqual(['lodash']);
    });

    it('rejects atomically when one package flag is valid and the other is invalid', async () => {
      const res = await addPkg({ apt: 'curl', npm: 'bad;id' });
      expect(res.ok).toBe(false);
      const row = (await getContainerConfig(GID))!;
      expect(JSON.parse(row.packages_apt)).toEqual([]);
      expect(JSON.parse(row.packages_npm)).toEqual([]);
    });

    it('still lets remove-package delete legacy invalid entries', async () => {
      await getDb().run(
        'UPDATE container_configs SET packages_apt = ?, packages_npm = ? WHERE agent_group_id = ?',
        JSON.stringify(['curl', 'bad;id']),
        JSON.stringify(['lodash', "bad'pkg"]),
        GID,
      );

      expect((await removePkg({ apt: 'bad;id' })).ok).toBe(true);
      expect((await removePkg({ npm: "bad'pkg" })).ok).toBe(true);

      const row = (await getContainerConfig(GID))!;
      expect(JSON.parse(row.packages_apt)).toEqual(['curl']);
      expect(JSON.parse(row.packages_npm)).toEqual(['lodash']);
    });
  });
});
