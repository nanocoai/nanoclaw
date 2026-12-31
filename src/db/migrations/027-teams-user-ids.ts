import type { DbDriver } from '../driver.js';
import type { Migration } from './index.js';
import { log } from '../../log.js';

/**
 * Give bare Teams user ids their channel prefix.
 *
 * The sender resolver used to treat any colon as a channel prefix, so a Teams
 * id ("29:...", "8:orgid:...") was stored bare, while the setup wizard and a
 * card click stored "teams:29:...". The resolver now always adds the own
 * prefix, so a bare row would no longer match the person it belongs to.
 *
 * Which rows: users with kind 'teams', an id without the 'teams:' prefix, and
 * a native Teams shape (digits, then a colon). The kind filter keeps out colon
 * ids another channel wrote under the old rule (those are not Teams people);
 * the shape filter keeps out operator ids such as cli:local written on a Teams
 * chat.
 *
 * When one person exists under both forms, the result is the union, and the
 * prefixed row wins wherever both hold the same key: the same account already
 * acts with both sets today (the resolver read the bare row, a card click the
 * prefixed one), so the union grants nothing it could not use, and dropping a
 * side could demote an owner. Every person moved is logged by id.
 *
 * Also covered: repeated global-role rows end as one (the earliest grant); a
 * decline stamp's row id, which embeds the sender id; and argument values
 * naming the person in held ncl requests. A prefixed row of another kind is
 * not merged into: both rows stay, with a warning.
 */
const TEAMS_NATIVE_ID = /^\d+:/;

export const migration027: Migration = {
  version: 27,
  name: 'teams-user-ids',
  async up(db) {
    const candidates = await db.all<{ id: string; display_name: string | null; created_at: string }>(
      `SELECT id, display_name, created_at FROM users WHERE kind = 'teams' AND id NOT LIKE 'teams:%'`,
    );
    const bare = candidates.filter((row) => TEAMS_NATIVE_ID.test(row.id));
    for (const row of bare) await moveUser(db, row);
    if (bare.length > 0) log.info('teams-user-ids migration: prefixed bare Teams ids', { count: bare.length });
  },
};

async function moveUser(
  db: DbDriver,
  row: { id: string; display_name: string | null; created_at: string },
): Promise<void> {
  const from = row.id;
  const to = `teams:${from}`;
  const existing = await db.get<{ kind: string }>('SELECT kind FROM users WHERE id = ?', to);
  // A prefixed row of another kind was not written by the Teams adapter (e.g.
  // an operator id typed on another channel). Merging would hand its roles to
  // this person, or this person's to it; leave both rows for the operator.
  if (existing && existing.kind !== 'teams') {
    log.warn('teams-user-ids migration: not merged, the prefixed id belongs to another kind', {
      from,
      to,
      kind: existing.kind,
    });
    return;
  }
  const merged = existing !== undefined;

  // 1. The prefixed user row exists before anything points at it.
  if (merged) {
    await db.run('UPDATE users SET display_name = COALESCE(display_name, ?) WHERE id = ?', row.display_name, to);
  } else {
    await db.run(
      `INSERT INTO users (id, kind, display_name, created_at) VALUES (?, 'teams', ?, ?)`,
      to,
      row.display_name,
      row.created_at,
    );
  }

  // 2. Keyed rows: drop the bare row where the prefixed one already holds the
  //    key, then move the rest. NULL agent_group_id (a global role) is matched
  //    NULL-safely: SQLite lets NULL rows repeat a primary key.
  const droppedRoles = await db.run(
    `DELETE FROM user_roles WHERE user_id = ? AND EXISTS (
       SELECT 1 FROM user_roles k WHERE k.user_id = ? AND k.role = user_roles.role
          AND k.agent_group_id IS NOT DISTINCT FROM user_roles.agent_group_id)`,
    from,
    to,
  );
  const movedRoles = await db.run('UPDATE user_roles SET user_id = ? WHERE user_id = ?', to, from);
  // Global roles (NULL agent_group_id) can repeat under one id, so two bare
  // rows for the same role would now both sit under the new id. Keep one,
  // the earliest grant.
  const repeated = await db.all<{ role: string; agent_group_id: string | null }>(
    `SELECT role, agent_group_id FROM user_roles WHERE user_id = ?
      GROUP BY role, agent_group_id HAVING COUNT(*) > 1`,
    to,
  );
  for (const key of repeated) {
    const keep = (await db.get<{ granted_by: string | null; granted_at: string }>(
      `SELECT granted_by, granted_at FROM user_roles
        WHERE user_id = ? AND role = ? AND agent_group_id IS NOT DISTINCT FROM ?
        ORDER BY granted_at LIMIT 1`,
      to,
      key.role,
      key.agent_group_id,
    ))!;
    await db.run(
      'DELETE FROM user_roles WHERE user_id = ? AND role = ? AND agent_group_id IS NOT DISTINCT FROM ?',
      to,
      key.role,
      key.agent_group_id,
    );
    await db.run(
      'INSERT INTO user_roles (user_id, role, agent_group_id, granted_by, granted_at) VALUES (?, ?, ?, ?, ?)',
      to,
      key.role,
      key.agent_group_id,
      keep.granted_by,
      keep.granted_at,
    );
  }

  const droppedMembers = await db.run(
    `DELETE FROM agent_group_members WHERE user_id = ? AND EXISTS (
       SELECT 1 FROM agent_group_members k WHERE k.user_id = ? AND k.agent_group_id = agent_group_members.agent_group_id)`,
    from,
    to,
  );
  const movedMembers = await db.run('UPDATE agent_group_members SET user_id = ? WHERE user_id = ?', to, from);

  const droppedDms = await db.run(
    `DELETE FROM user_dms WHERE user_id = ? AND EXISTS (
       SELECT 1 FROM user_dms k WHERE k.user_id = ? AND k.channel_type = user_dms.channel_type)`,
    from,
    to,
  );
  await db.run('UPDATE user_dms SET user_id = ? WHERE user_id = ?', to, from);

  // An open request from the same person in the same chat: keep the prefixed
  // one. The bare row's card then finds nothing when clicked.
  const droppedPending = await db.run(
    `DELETE FROM pending_sender_approvals WHERE sender_identity = ? AND EXISTS (
       SELECT 1 FROM pending_sender_approvals k WHERE k.sender_identity = ?
          AND k.messaging_group_id = pending_sender_approvals.messaging_group_id)`,
    from,
    to,
  );
  // A kept request adds this id as a member when approved; its stored message
  // replays under the new rule and resolves to the same id.
  await db.run('UPDATE pending_sender_approvals SET sender_identity = ? WHERE sender_identity = ?', to, from);
  // A decline stamp's row id embeds the sender id ('decline:<chat>:<sender>').
  await db.run(
    `UPDATE pending_sender_approvals SET id = 'decline:' || messaging_group_id || ':' || sender_identity
      WHERE sender_identity = ? AND id = 'decline:' || messaging_group_id || ':' || ?`,
    to,
    from,
  );

  // 3. Plain references.
  for (const [table, column] of [
    ['user_roles', 'granted_by'],
    ['agent_group_members', 'added_by'],
    ['pending_sender_approvals', 'approver_user_id'],
    ['pending_channel_approvals', 'approver_user_id'],
    ['pending_approvals', 'approver_user_id'],
    ['agent_message_policies', 'approver'],
    ['unregistered_senders', 'user_id'],
  ] as const) {
    await db.run(`UPDATE ${table} SET ${column} = ? WHERE ${column} = ?`, to, from);
  }

  // A held ncl request stores its arguments; a value naming this person (e.g.
  // --user-id 29:...) must name the new id when it is approved and replayed.
  // Only exact matches are rewritten, in cli_command rows only.
  const held = await db.all<{ approval_id: string; payload: string }>(
    `SELECT approval_id, payload FROM pending_approvals WHERE action = 'cli_command'`,
  );
  for (const approval of held) {
    const rewritten = rewriteCliArgs(approval.payload, from, to);
    if (rewritten !== null) {
      await db.run('UPDATE pending_approvals SET payload = ? WHERE approval_id = ?', rewritten, approval.approval_id);
    }
  }

  // 4. Nothing points at the bare row any more.
  await db.run('DELETE FROM users WHERE id = ?', from);

  log.info('teams-user-ids migration: moved user', {
    from,
    to,
    merged,
    rolesMoved: movedRoles.changes,
    rolesDropped: droppedRoles.changes,
    membershipsMoved: movedMembers.changes,
    membershipsDropped: droppedMembers.changes,
    dmsDropped: droppedDms.changes,
    pendingDropped: droppedPending.changes,
  });
}

/** The payload with every argument value equal to `from` replaced, or null if none was. */
function rewriteCliArgs(payload: string, from: string, to: string): string | null {
  let parsed: { frame?: { args?: Record<string, unknown> } };
  try {
    parsed = JSON.parse(payload) as typeof parsed;
  } catch {
    return null;
  }
  const args = parsed.frame?.args;
  if (!args || typeof args !== 'object') return null;
  let changed = false;
  for (const [key, value] of Object.entries(args)) {
    if (value === from) {
      args[key] = to;
      changed = true;
    } else if (Array.isArray(value) && value.includes(from)) {
      args[key] = value.map((v) => (v === from ? to : v));
      changed = true;
    }
  }
  return changed ? JSON.stringify(parsed) : null;
}
