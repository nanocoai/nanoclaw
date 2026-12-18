/**
 * Migration 027: bare Teams user ids get their prefix, and a person stored
 * under both forms ends as one user holding the union of both.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { InboundEvent } from '../../channels/adapter.js';
import { resolveSender } from '../../modules/permissions/sender-identity.js';
import { closeDb, getDb, initSqliteTestDb } from '../connection.js';
import { migrations, runMigrations } from './index.js';

const T = '2026-12-01T00:00:00.000Z';

async function seed(): Promise<void> {
  const db = getDb();
  await db.run(
    `INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('ag-1', 'A', 'a', ?), ('ag-2', 'B', 'b', ?)`,
    T,
    T,
  );
  await db.run(
    `INSERT INTO messaging_groups (id, channel_type, platform_id, instance, created_at)
     VALUES ('mg-dm-alice', 'teams', 'teams:dm-a', 'teams', ?), ('mg-chan', 'teams', 'teams:chan', 'teams', ?)`,
    T,
    T,
  );
  const user = (id: string, kind: string, name: string | null) =>
    db.run('INSERT INTO users (id, kind, display_name, created_at) VALUES (?, ?, ?, ?)', id, kind, name, T);
  const role = (userId: string, r: string, ag: string | null, by: string | null = null) =>
    db.run(
      'INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)',
      userId,
      r,
      ag,
      by,
      T,
    );
  const member = (userId: string, ag: string, by: string | null = null) =>
    db.run(
      'INSERT INTO agent_group_members (user_id, agent_group_id, added_by, added_at) VALUES (?, ?, ?, ?)',
      userId,
      ag,
      by,
      T,
    );

  // Alice: bare only (set up by the old init-first-agent).
  await user('29:alice', 'teams', 'Alice');
  await role('29:alice', 'owner', null);
  await member('29:alice', 'ag-1');
  await db.run(
    `INSERT INTO user_dms (user_id, channel_type, messaging_group_id, resolved_at) VALUES ('29:alice', 'teams', 'mg-dm-alice', ?)`,
    T,
  );

  // Bob: both forms. Bare: global owner + admin of ag-1. Prefixed: admin of
  // ag-1 (same key) and a member of ag-2, with no display name.
  await user('29:bob', 'teams', 'Bob');
  await user('teams:29:bob', 'teams', null);
  await role('29:bob', 'owner', null);
  await role('29:bob', 'admin', 'ag-1');
  await role('teams:29:bob', 'admin', 'ag-1');
  await member('teams:29:bob', 'ag-2');

  // Carol: both forms, each a global owner: the NULL-keyed duplicate.
  await user('8:orgid:carol', 'teams', 'Carol');
  await user('teams:8:orgid:carol', 'teams', 'Carol');
  await role('8:orgid:carol', 'owner', null);
  await role('teams:8:orgid:carol', 'owner', null);

  // Dan: a member Alice added, so added_by points at the bare id.
  await user('teams:29:dan', 'teams', 'Dan');
  await member('teams:29:dan', 'ag-2', '29:alice');
  await role('teams:29:dan', 'admin', 'ag-2', '29:alice');

  // Frank: two bare global-owner rows (NULL group lets them repeat).
  await user('29:frank', 'teams', 'Frank');
  await role('29:frank', 'owner', null);
  await db.run(
    `INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES ('29:frank', 'owner', NULL, NULL, '2026-11-01T00:00:00.000Z')`,
  );

  // Gail: declined before, so a decline stamp keyed on the bare id.
  await user('29:gail', 'teams', 'Gail');
  await db.run(
    `INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, sender_name, original_message, approver_user_id, created_at)
     VALUES ('decline:mg-chan:29:gail', 'mg-chan', 'ag-1', '29:gail', 'Gail', ?, '', ?)`,
    teamsMessage('29:gail'),
    T,
  );

  // Hank: the bare Teams row, and a prefixed row of another kind.
  await user('29:hank', 'teams', 'Hank');
  await user('teams:29:hank', 'discord', 'not Hank');
  await role('29:hank', 'admin', 'ag-1');
  await role('teams:29:hank', 'owner', null);

  // A held ncl request naming Alice.
  await db.run(
    `INSERT INTO pending_approvals (approval_id, request_id, action, payload, created_at)
     VALUES ('appr-1', 'req-1', 'cli_command', ?, ?), ('appr-2', 'req-2', 'install_packages', ?, ?)`,
    JSON.stringify({
      frame: { id: 'f', command: 'roles-grant', args: { user_id: '29:alice', role: 'admin', also: ['29:alice', 'x'] } },
      callerContext: { caller: 'host' },
    }),
    T,
    JSON.stringify({ apt: ['29:alice'] }),
    T,
  );

  // Not Teams people: a colon id another channel wrote, and operator ids.
  await user('29:x', 'discord', 'X');
  await user('cli:local', 'teams', 'cli');
  await user('telegram:42', 'teams', 'T');
}

function teamsMessage(authorId: string): string {
  const event: InboundEvent = {
    channelType: 'teams',
    platformId: 'teams:chan',
    threadId: null,
    message: {
      id: 'm',
      kind: 'chat-sdk',
      timestamp: T,
      content: JSON.stringify({ text: 'hi', author: { userId: authorId, fullName: 'E' }, senderId: authorId }),
    },
  };
  return JSON.stringify(event);
}

async function seedPending(): Promise<void> {
  const db = getDb();
  await db.run(`INSERT INTO users (id, kind, display_name, created_at) VALUES ('29:erin', 'teams', 'Erin', ?)`, T);
  const pending = (id: string, sender: string) =>
    db.run(
      `INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, sender_name, original_message, approver_user_id, created_at)
       VALUES (?, 'mg-chan', 'ag-1', ?, 'Erin', ?, '29:alice', ?)`,
      id,
      sender,
      teamsMessage('29:erin'),
      T,
    );
  // Erin wrote twice: once stored bare (old rule), once prefixed.
  await pending('nsa-bare', '29:erin');
  await pending('nsa-prefixed', 'teams:29:erin');
}

const roles = (userId: string) =>
  getDb().all<{ role: string; agent_group_id: string | null }>(
    'SELECT role, agent_group_id FROM user_roles WHERE user_id = ? ORDER BY role, agent_group_id',
    userId,
  );
const memberships = async (userId: string) =>
  (
    await getDb().all<{ agent_group_id: string }>(
      'SELECT agent_group_id FROM agent_group_members WHERE user_id = ? ORDER BY agent_group_id',
      userId,
    )
  ).map((r) => r.agent_group_id);
const userIds = async () => (await getDb().all<{ id: string }>('SELECT id FROM users ORDER BY id')).map((r) => r.id);

describe('migration 027 teams-user-ids', () => {
  beforeEach(async () => {
    const db = await initSqliteTestDb();
    await runMigrations(
      db,
      migrations.filter((m) => m.name !== 'teams-user-ids'),
    );
    await seed();
    await seedPending();
    await runMigrations(db);
  });

  afterEach(async () => {
    await closeDb();
  });

  it('prefixes a bare-only Teams user and moves everything it holds', async () => {
    expect(await roles('teams:29:alice')).toEqual([{ role: 'owner', agent_group_id: null }]);
    expect(await memberships('teams:29:alice')).toEqual(['ag-1']);
    const dm = await getDb().get<{ user_id: string }>(
      `SELECT user_id FROM user_dms WHERE messaging_group_id = 'mg-dm-alice'`,
    );
    expect(dm?.user_id).toBe('teams:29:alice');
    expect(
      (await getDb().get<{ display_name: string }>(`SELECT display_name FROM users WHERE id = 'teams:29:alice'`))
        ?.display_name,
    ).toBe('Alice');
  });

  it('merges a person under both forms into the union, without duplicate keys', async () => {
    expect(await roles('teams:29:bob')).toEqual([
      { role: 'admin', agent_group_id: 'ag-1' },
      { role: 'owner', agent_group_id: null },
    ]);
    expect(await memberships('teams:29:bob')).toEqual(['ag-2']);
    // The prefixed row had no name; the bare one's fills it.
    expect(
      (await getDb().get<{ display_name: string }>(`SELECT display_name FROM users WHERE id = 'teams:29:bob'`))
        ?.display_name,
    ).toBe('Bob');
  });

  it('keeps one global role when both forms held it (NULL group)', async () => {
    expect(await roles('teams:8:orgid:carol')).toEqual([{ role: 'owner', agent_group_id: null }]);
  });

  it('rewrites granted_by and added_by', async () => {
    const m = await getDb().get<{ added_by: string }>(
      `SELECT added_by FROM agent_group_members WHERE user_id = 'teams:29:dan'`,
    );
    const r = await getDb().get<{ granted_by: string }>(
      `SELECT granted_by FROM user_roles WHERE user_id = 'teams:29:dan'`,
    );
    expect(m?.added_by).toBe('teams:29:alice');
    expect(r?.granted_by).toBe('teams:29:alice');
  });

  it('leaves ids that are not native Teams ids alone', async () => {
    const ids = await userIds();
    expect(ids).toEqual(expect.arrayContaining(['29:x', 'cli:local', 'telegram:42']));
    expect(ids).not.toContain('teams:29:x');
    expect(ids).not.toContain('teams:cli:local');
    // No bare Teams id is left, and nothing points at one.
    expect(ids.filter((id) => /^\d+:/.test(id) && id !== '29:x')).toEqual(['29:hank']);
  });

  it('keeps one pending request per person and chat, matching what its replay resolves to', async () => {
    const rows = await getDb().all<{
      id: string;
      sender_identity: string;
      approver_user_id: string;
      original_message: string;
    }>(
      `SELECT id, sender_identity, approver_user_id, original_message FROM pending_sender_approvals WHERE sender_name = 'Erin'`,
    );
    expect(rows.map((r) => r.id)).toEqual(['nsa-prefixed']);
    const [row] = rows;
    expect(row.sender_identity).toBe('teams:29:erin');
    expect(row.approver_user_id).toBe('teams:29:alice');
    // Approval adds sender_identity as a member and replays original_message:
    // both must name the same user, or the approved person stays held.
    expect(resolveSender(JSON.parse(row.original_message) as InboundEvent)?.userId).toBe(row.sender_identity);
  });

  it('leaves one row when two bare rows held the same global role', async () => {
    expect(await roles('teams:29:frank')).toEqual([{ role: 'owner', agent_group_id: null }]);
    const kept = await getDb().get<{ granted_at: string }>(
      `SELECT granted_at FROM user_roles WHERE user_id = 'teams:29:frank'`,
    );
    expect(kept?.granted_at).toBe('2026-11-01T00:00:00.000Z'); // the earliest grant
  });

  it('rewrites a decline stamp, row id included', async () => {
    const stamp = await getDb().get<{ id: string; sender_identity: string }>(
      `SELECT id, sender_identity FROM pending_sender_approvals WHERE sender_name = 'Gail'`,
    );
    expect(stamp).toEqual({ id: 'decline:mg-chan:teams:29:gail', sender_identity: 'teams:29:gail' });
  });

  it('does not merge into a prefixed row of another kind', async () => {
    const ids = await userIds();
    expect(ids).toEqual(expect.arrayContaining(['29:hank', 'teams:29:hank']));
    expect(await roles('29:hank')).toEqual([{ role: 'admin', agent_group_id: 'ag-1' }]);
    expect(await roles('teams:29:hank')).toEqual([{ role: 'owner', agent_group_id: null }]);
  });

  it('rewrites the person in a held ncl request, and only exact values in cli_command rows', async () => {
    const rows = await getDb().all<{ approval_id: string; payload: string }>(
      'SELECT approval_id, payload FROM pending_approvals ORDER BY approval_id',
    );
    const cli = JSON.parse(rows[0].payload) as { frame: { args: Record<string, unknown> } };
    expect(cli.frame.args).toEqual({ user_id: 'teams:29:alice', role: 'admin', also: ['teams:29:alice', 'x'] });
    expect(JSON.parse(rows[1].payload)).toEqual({ apt: ['29:alice'] });
  });

  it('a lone bare pending request is renamed, not dropped', async () => {
    await closeDb();
    const db = await initSqliteTestDb();
    await runMigrations(
      db,
      migrations.filter((m) => m.name !== 'teams-user-ids'),
    );
    await seed();
    await db.run(`INSERT INTO users (id, kind, display_name, created_at) VALUES ('29:erin', 'teams', 'Erin', ?)`, T);
    await db.run(
      `INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, sender_name, original_message, approver_user_id, created_at)
       VALUES ('nsa-1', 'mg-chan', 'ag-1', '29:erin', 'Erin', ?, '29:alice', ?)`,
      teamsMessage('29:erin'),
      T,
    );
    await runMigrations(db);
    const row = await getDb().get<{ sender_identity: string }>(
      `SELECT sender_identity FROM pending_sender_approvals WHERE id = 'nsa-1'`,
    );
    expect(row?.sender_identity).toBe('teams:29:erin');
  });
});
