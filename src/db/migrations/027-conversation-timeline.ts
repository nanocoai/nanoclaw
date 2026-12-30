import type { Migration } from './index.js';

/**
 * Each conversation's top-level talk, recorded as the Host sees it, for the
 * session backfill (src/modules/cross-session-context/timeline.ts): a
 * session's root user message and its top-level agent posts. The backfill
 * reads these rows instead of opening each sibling session's mailbox.
 * Nothing waits for a row to be written, so one can be on its way in while its
 * session is deleted. The foreign key settles that in the database: the delete
 * takes the rows with it, and a row that comes later is refused. There is none
 * to the chat: an insert locks each row it refers to, and with two it can
 * deadlock with a chat delete on PostgreSQL.
 */
export const migration027: Migration = {
  version: 27,
  name: 'conversation-timeline',
  async up(db) {
    await db.exec(`
      CREATE TABLE conversation_timeline (
        id TEXT PRIMARY KEY,
        agent_group_id TEXT NOT NULL,
        messaging_group_id TEXT NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        timestamp TEXT NOT NULL,
        sender TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        text TEXT NOT NULL,
        self INTEGER NOT NULL,
        platform_message_id TEXT
      );
      CREATE INDEX idx_conversation_timeline_conversation
        ON conversation_timeline(agent_group_id, messaging_group_id, timestamp);
      CREATE INDEX idx_conversation_timeline_session ON conversation_timeline(session_id);
    `);
  },
};
