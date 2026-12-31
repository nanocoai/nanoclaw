/**
 * Migration 028: WhatsApp messages held for approval under an adapter that put
 * the JID only in `sender` get a `senderId`, so they replay as the same person.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { InboundEvent } from '../../channels/adapter.js';
import { resolveSender } from '../../modules/permissions/sender-identity.js';
import { closeDb, getDb, initSqliteTestDb } from '../connection.js';
import { migrations, runMigrations } from './index.js';

const T = '2026-12-01T00:00:00.000Z';

function held(channelType: string, content: Record<string, unknown>): string {
  const event: InboundEvent = {
    channelType,
    platformId: 'chat',
    threadId: null,
    message: { id: 'm', kind: 'chat', content: JSON.stringify(content), timestamp: T },
  };
  return JSON.stringify(event);
}

async function stored(table: string, key: string, value: string): Promise<InboundEvent> {
  const row = await getDb().get<{ original_message: string }>(
    `SELECT original_message FROM ${table} WHERE ${key} = ?`,
    value,
  );
  return JSON.parse(row!.original_message) as InboundEvent;
}

const OLD = { sender: '4915@s.whatsapp.net', senderName: 'Old', text: 'hi' };
const CURRENT = { sender: '4915@s.whatsapp.net', senderId: 'whatsapp:4916@s.whatsapp.net', text: 'hi' };

describe('migration 028 whatsapp-held-sender-id', () => {
  beforeEach(async () => {
    const db = await initSqliteTestDb();
    await runMigrations(
      db,
      migrations.filter((m) => m.name !== 'whatsapp-held-sender-id'),
    );
    await db.run(`INSERT INTO agent_groups (id, name, folder, created_at) VALUES ('ag-1', 'A', 'a', ?)`, T);
    await db.run(
      `INSERT INTO messaging_groups (id, channel_type, platform_id, instance, created_at)
       VALUES ('mg-wa', 'whatsapp', 'wa', 'whatsapp', ?), ('mg-wa2', 'whatsapp', 'wa2', 'whatsapp', ?),
              ('mg-dc', 'deltachat', 'dc', 'deltachat', ?)`,
      T,
      T,
      T,
    );
    const sender = (id: string, mg: string, msg: string) =>
      db.run(
        `INSERT INTO pending_sender_approvals (id, messaging_group_id, agent_group_id, sender_identity, sender_name, original_message, approver_user_id, created_at)
         VALUES (?, ?, 'ag-1', ?, 'x', ?, '', ?)`,
        id,
        mg,
        `sender-${id}`,
        msg,
        T,
      );
    await sender('old', 'mg-wa', held('whatsapp', OLD));
    await sender('current', 'mg-wa', held('whatsapp', CURRENT));
    await sender('name', 'mg-wa', held('whatsapp', { sender: 'Bob', text: 'hi' }));
    await sender('other-channel', 'mg-dc', held('deltachat', { sender: 'bob@example.org', text: 'hi' }));
    await sender('not-json', 'mg-wa', 'not json');
    await db.run(
      `INSERT INTO pending_channel_approvals (messaging_group_id, agent_group_id, original_message, approver_user_id, created_at)
       VALUES ('mg-wa2', 'ag-1', ?, '', ?)`,
      held('whatsapp', OLD),
      T,
    );
    await runMigrations(db);
  });

  afterEach(async () => {
    await closeDb();
  });

  it('gives a held old-adapter message the id the old rule stored for it', async () => {
    const event = await stored('pending_sender_approvals', 'id', 'old');
    expect(JSON.parse(event.message.content)).toEqual({ ...OLD, senderId: 'whatsapp:4915@s.whatsapp.net' });
    expect(resolveSender(event)?.userId).toBe('whatsapp:4915@s.whatsapp.net');
  });

  it('covers held channel registrations too', async () => {
    const event = await stored('pending_channel_approvals', 'messaging_group_id', 'mg-wa2');
    expect(resolveSender(event)?.userId).toBe('whatsapp:4915@s.whatsapp.net');
  });

  it('leaves a senderId that is there, a name, another channel and unreadable rows alone', async () => {
    expect(JSON.parse((await stored('pending_sender_approvals', 'id', 'current')).message.content)).toEqual(CURRENT);
    expect(JSON.parse((await stored('pending_sender_approvals', 'id', 'name')).message.content)).toEqual({
      sender: 'Bob',
      text: 'hi',
    });
    expect(JSON.parse((await stored('pending_sender_approvals', 'id', 'other-channel')).message.content)).toEqual({
      sender: 'bob@example.org',
      text: 'hi',
    });
    const raw = await getDb().get<{ original_message: string }>(
      `SELECT original_message FROM pending_sender_approvals WHERE id = 'not-json'`,
    );
    expect(raw?.original_message).toBe('not json');
  });
});
