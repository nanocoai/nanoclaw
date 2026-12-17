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
  const merged = (await db.get('SELECT 1 FROM users WHERE id = ?', to)) !== undefined;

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
