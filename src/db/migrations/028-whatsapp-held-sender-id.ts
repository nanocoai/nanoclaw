import type { Migration } from './index.js';
import { log } from '../../log.js';

/**
 * Give held WhatsApp messages a `senderId`.
 *
 * The sender resolver reads the handle from `senderId` only. WhatsApp adapters
 * before the one that sends `senderId` put the JID in `sender`, so a message
 * held for approval under such an adapter would replay as no one. Held
 * messages are a fixed set at upgrade time: each one whose content has no
 * `senderId` and a JID in `sender` (it has an '@') gets
 * `senderId: whatsapp:<jid>`, the id the old rule stored for it. Nothing else
 * in the row changes.
 */
export const migration028: Migration = {
  version: 28,
  name: 'whatsapp-held-sender-id',
  async up(db) {
    const tables = [
      { table: 'pending_sender_approvals', key: 'id' },
      { table: 'pending_channel_approvals', key: 'messaging_group_id' },
    ] as const;
    for (const { table, key } of tables) {
      const rows = await db.all<{ k: string; original_message: string }>(
        `SELECT ${key} AS k, original_message FROM ${table}`,
      );
      for (const row of rows) {
        const rewritten = withSenderId(row.original_message);
        if (rewritten === null) continue;
        await db.run(`UPDATE ${table} SET original_message = ? WHERE ${key} = ?`, rewritten, row.k);
        log.info('whatsapp-held-sender-id migration: held message given a senderId', { table, [key]: row.k });
      }
    }
  },
};

/** The stored event with `senderId` added, or null if it needs none. */
export function withSenderId(stored: string): string | null {
  let event: { channelType?: unknown; message?: { content?: unknown } };
  try {
    event = JSON.parse(stored) as typeof event;
  } catch {
    return null;
  }
  if (event.channelType !== 'whatsapp' || typeof event.message?.content !== 'string') return null;
  let content: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(event.message.content);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    content = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const sender = content.sender;
  if (typeof content.senderId === 'string' && content.senderId.length > 0) return null;
  if (typeof sender !== 'string' || !sender.includes('@')) return null;
  content.senderId = sender.startsWith('whatsapp:') ? sender : `whatsapp:${sender}`;
  event.message.content = JSON.stringify(content);
  return JSON.stringify(event);
}
