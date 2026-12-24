import type { PendingApproval, PendingQuestion, Session } from '../types.js';
import { getDb, hasTable } from './connection.js';

// ── Sessions ──

export const TASKS_SYSTEM_THREAD_ID = 'system:tasks';

export async function createSession(session: Session): Promise<void> {
  await getDb().run(
    `INSERT INTO sessions (id, agent_group_id, messaging_group_id, thread_id, agent_provider, status, container_status, last_active, created_at)
       VALUES (@id, @agent_group_id, @messaging_group_id, @thread_id, @agent_provider, @status, @container_status, @last_active, @created_at)`,
    session,
  );
}

export async function getSession(id: string): Promise<Session | undefined> {
  return getDb().get<Session>('SELECT * FROM sessions WHERE id = ?', id);
}

export async function findSession(messagingGroupId: string, threadId: string | null): Promise<Session | undefined> {
  if (threadId) {
    return getDb().get<Session>(
      'SELECT * FROM sessions WHERE messaging_group_id = ? AND thread_id = ? AND status = ?',
      messagingGroupId,
      threadId,
      'active',
    );
  }
  return getDb().get<Session>(
    'SELECT * FROM sessions WHERE messaging_group_id = ? AND thread_id IS NULL AND status = ?',
    messagingGroupId,
    'active',
  );
}

/**
 * Session lookup scoped to a specific agent group. Needed when multiple
 * agents are wired to the same messaging group + thread (fan-out) — the
 * plain `findSession` would return whichever agent's session happened to
 * be first and route to the wrong container.
 */
export async function findSessionForAgent(
  agentGroupId: string,
  messagingGroupId: string,
  threadId: string | null,
): Promise<Session | undefined> {
  if (threadId) {
    return getDb().get<Session>(
      "SELECT * FROM sessions WHERE agent_group_id = ? AND messaging_group_id = ? AND thread_id = ? AND status = 'active'",
      agentGroupId,
      messagingGroupId,
      threadId,
    );
  }
  return getDb().get<Session>(
    "SELECT * FROM sessions WHERE agent_group_id = ? AND messaging_group_id = ? AND thread_id IS NULL AND status = 'active'",
    agentGroupId,
    messagingGroupId,
  );
}

/** Find an active session scoped to an agent group (ignoring messaging group). */
export async function findSessionByAgentGroup(agentGroupId: string): Promise<Session | undefined> {
  return getDb().get<Session>(
    `SELECT * FROM sessions
       WHERE agent_group_id = ?
         AND status = 'active'
         AND NOT (messaging_group_id IS NULL AND thread_id IS NOT NULL AND thread_id LIKE 'system:%')
       ORDER BY created_at DESC
       LIMIT 1`,
    agentGroupId,
  );
}

export async function getSessionsByAgentGroup(agentGroupId: string): Promise<Session[]> {
  return getDb().all<Session>('SELECT * FROM sessions WHERE agent_group_id = ?', agentGroupId);
}

/**
 * A conversation's most recently active sessions: active rows of one agent
 * group × messaging group whose `last_active` is at or after `activeSinceIso`
 * (ISO-8601 UTC), newest first, at most `limit`. Bounded on purpose: callers
 * on the message path must never need the whole session list of a busy
 * channel. Sessions that never received a message (`last_active` NULL) are
 * excluded.
 */
export async function getRecentConversationSessions(
  agentGroupId: string,
  messagingGroupId: string,
  activeSinceIso: string,
  limit: number,
): Promise<Session[]> {
  return getDb().all<Session>(
    `SELECT * FROM sessions
       WHERE agent_group_id = ? AND messaging_group_id = ? AND status = 'active'
         AND last_active IS NOT NULL AND last_active >= ?
       ORDER BY last_active DESC
       LIMIT ?`,
    agentGroupId,
    messagingGroupId,
    activeSinceIso,
    limit,
  );
}

export async function findSystemSession(agentGroupId: string, threadId: string): Promise<Session | undefined> {
  return getDb().get<Session>(
    `SELECT * FROM sessions
       WHERE agent_group_id = ?
         AND messaging_group_id IS NULL
         AND thread_id = ?
         AND status = 'active'
       ORDER BY created_at DESC
       LIMIT 1`,
    agentGroupId,
    threadId,
  );
}

/** Per-task session thread id for a scheduled task series. */
export function taskThreadId(seriesId: string): string {
  return `${TASKS_SYSTEM_THREAD_ID}:${seriesId}`;
}

/** True for any task session thread — a per-series one or the legacy shared one. */
export function isTaskThread(threadId: string | null): boolean {
  return threadId === TASKS_SYSTEM_THREAD_ID || (threadId?.startsWith(`${TASKS_SYSTEM_THREAD_ID}:`) ?? false);
}

/** Task sessions for a group — active by default, optionally including closed history. */
export async function findTaskSessions(agentGroupId: string, includeClosed = false): Promise<Session[]> {
  return getDb().all<Session>(
    `SELECT * FROM sessions
      WHERE agent_group_id = ?
        AND messaging_group_id IS NULL
        ${includeClosed ? '' : "AND status = 'active'"}
         AND (thread_id = ? OR thread_id LIKE ?)
       ORDER BY created_at DESC`,
    agentGroupId,
    TASKS_SYSTEM_THREAD_ID,
    `${TASKS_SYSTEM_THREAD_ID}:%`,
  );
}

export async function getActiveSessions(): Promise<Session[]> {
  return getDb().all<Session>("SELECT * FROM sessions WHERE status = 'active'");
}

export async function getRunningSessions(): Promise<Session[]> {
  return getDb().all<Session>("SELECT * FROM sessions WHERE container_status IN ('running', 'idle')");
}

export async function updateSession(
  id: string,
  updates: Partial<Pick<Session, 'status' | 'container_status' | 'last_active' | 'agent_provider'>>,
): Promise<void> {
  const fields: string[] = [];
  const values: Record<string, unknown> = { id };

  for (const [key, value] of Object.entries(updates)) {
    if (value !== undefined) {
      fields.push(`${key} = @${key}`);
      values[key] = value;
    }
  }
  if (fields.length === 0) return;

  await getDb().run(`UPDATE sessions SET ${fields.join(', ')} WHERE id = @id`, values);
}

/** Give a session with no chat a chat; false when it already has one. */
export async function bindUnboundSession(id: string, messagingGroupId: string): Promise<boolean> {
  const result = await getDb().run(
    'UPDATE sessions SET messaging_group_id = ? WHERE id = ? AND messaging_group_id IS NULL',
    messagingGroupId,
    id,
  );
  return result.changes > 0;
}

/** Undo bindUnboundSession, only while the session still has that chat. */
export async function unbindSession(id: string, messagingGroupId: string): Promise<void> {
  await getDb().run(
    'UPDATE sessions SET messaging_group_id = NULL WHERE id = ? AND messaging_group_id = ?',
    id,
    messagingGroupId,
  );
}

export async function deleteSession(id: string): Promise<void> {
  await getDb().run('DELETE FROM sessions WHERE id = ?', id);
}

// ── Pending Questions ──

/** True when `id` exists in any host-owned approval table. */
export async function hasPendingApprovalId(id: string): Promise<boolean> {
  const db = getDb();
  if (await hasTable(db, 'pending_approvals')) {
    const row = await db.get<{ x: number }>('SELECT 1 AS x FROM pending_approvals WHERE approval_id = ? LIMIT 1', id);
    if (row !== undefined) return true;
  }
  if (await hasTable(db, 'pending_channel_approvals')) {
    const row = await db.get<{ x: number }>(
      'SELECT 1 AS x FROM pending_channel_approvals WHERE messaging_group_id = ? LIMIT 1',
      id,
    );
    if (row !== undefined) return true;
  }
  if (await hasTable(db, 'pending_sender_approvals')) {
    const row = await db.get<{ x: number }>('SELECT 1 AS x FROM pending_sender_approvals WHERE id = ? LIMIT 1', id);
    if (row !== undefined) return true;
  }
  return false;
}

/**
 * Insert a pending question row. Idempotent: when delivery fails and retries,
 * the second attempt calls this with the same question_id — without `OR
 * IGNORE` that would throw UNIQUE and prevent the retry from reaching the
 * actual send step. Returns true if a new row was inserted. Fails closed
 * (returns false) if `question_id` collides with any host-owned approval row.
 */
export async function createPendingQuestion(pq: PendingQuestion): Promise<boolean> {
  const db = getDb();
  return db.transaction(async () => {
    if (await hasPendingApprovalId(pq.question_id)) return false;
    const result = await db.run(
      `INSERT INTO pending_questions (question_id, session_id, message_out_id, platform_id, channel_type, thread_id, title, question, options_json, created_at)
         VALUES (@question_id, @session_id, @message_out_id, @platform_id, @channel_type, @thread_id, @title, @question, @options_json, @created_at)
         ON CONFLICT (question_id) DO NOTHING`,
      {
        question_id: pq.question_id,
        session_id: pq.session_id,
        message_out_id: pq.message_out_id,
        platform_id: pq.platform_id,
        channel_type: pq.channel_type,
        thread_id: pq.thread_id,
        title: pq.title,
        question: pq.question ?? '',
        options_json: JSON.stringify(pq.options),
        created_at: pq.created_at,
      },
    );
    return result.changes > 0;
  });
}

export async function getPendingQuestion(questionId: string): Promise<PendingQuestion | undefined> {
  const row = await getDb().get<Omit<PendingQuestion, 'options'> & { options_json: string }>(
    'SELECT * FROM pending_questions WHERE question_id = ?',
    questionId,
  );
  if (!row) return undefined;
  const { options_json, ...rest } = row;
  return { ...rest, options: JSON.parse(options_json) };
}

export async function deletePendingQuestion(questionId: string): Promise<void> {
  await getDb().run('DELETE FROM pending_questions WHERE question_id = ?', questionId);
}

// ── Pending Approvals ──

/**
 * Insert a pending approval row. Idempotent for the same reason as
 * createPendingQuestion: delivery retries with the same approval_id must not
 * fail on UNIQUE before the send step gets a chance to succeed.
 */
export async function createPendingApproval(
  pa: Partial<PendingApproval> &
    Pick<
      PendingApproval,
      'approval_id' | 'request_id' | 'action' | 'payload' | 'created_at' | 'title' | 'options_json'
    >,
): Promise<boolean> {
  const result = await getDb().run(
    `INSERT INTO pending_approvals
         (approval_id, session_id, request_id, action, payload, created_at,
          agent_group_id, channel_type, platform_id, instance, platform_message_id, expires_at, status,
          title, question, options_json, approver_user_id)
       VALUES
         (@approval_id, @session_id, @request_id, @action, @payload, @created_at,
          @agent_group_id, @channel_type, @platform_id, @instance, @platform_message_id, @expires_at, @status,
          @title, @question, @options_json, @approver_user_id)
       ON CONFLICT (approval_id) DO NOTHING`,
    {
      session_id: null,
      agent_group_id: null,
      channel_type: null,
      platform_id: null,
      instance: null,
      platform_message_id: null,
      expires_at: null,
      status: 'pending',
      question: '',
      approver_user_id: null,
      ...pa,
    },
  );
  return result.changes > 0;
}

export async function getPendingApproval(approvalId: string): Promise<PendingApproval | undefined> {
  return getDb().get<PendingApproval>('SELECT * FROM pending_approvals WHERE approval_id = ?', approvalId);
}

/** Atomically claim one approval state transition. */
export async function transitionPendingApprovalStatus(
  approvalId: string,
  expected: PendingApproval['status'],
  status: PendingApproval['status'],
): Promise<boolean> {
  const result = await getDb().run(
    'UPDATE pending_approvals SET status = ? WHERE approval_id = ? AND status = ?',
    status,
    approvalId,
    expected,
  );
  return result.changes > 0;
}

/**
 * Park an approval in the "rejected, awaiting reason" hold: the admin clicked
 * "Reject with reason…" and we're waiting for their one-line reply. `expiresAt`
 * is the deadline after which the host sweep finalizes a plain reject (so a
 * ghosted hold never strands the requesting agent). Reuses the otherwise-unused
 * `expires_at` column on module-initiated rows.
 */
export async function markApprovalAwaitingReason(approvalId: string, expiresAt: string): Promise<boolean> {
  const result = await getDb().run(
    "UPDATE pending_approvals SET status = 'awaiting_reason', expires_at = ? WHERE approval_id = ? AND status = 'pending'",
    expiresAt,
    approvalId,
  );
  return result.changes > 0;
}

/** Awaiting-reason approvals whose reply window has elapsed — the sweep's ghost set. */
export async function getExpiredAwaitingReasonApprovals(nowIso: string): Promise<PendingApproval[]> {
  return getDb().all<PendingApproval>(
    "SELECT * FROM pending_approvals WHERE status = 'awaiting_reason' AND expires_at IS NOT NULL AND expires_at <= ?",
    nowIso,
  );
}

export async function deletePendingApproval(approvalId: string): Promise<void> {
  await getDb().run('DELETE FROM pending_approvals WHERE approval_id = ?', approvalId);
}

export async function getPendingApprovalsByAction(action: string): Promise<PendingApproval[]> {
  return getDb().all<PendingApproval>('SELECT * FROM pending_approvals WHERE action = ?', action);
}

/**
 * Resolve ask_question render metadata for any card. Every row type includes
 * the original question body (empty on rows older than its migration) so the
 * bridge can retain it when the card resolves.
 */
export async function getAskQuestionRender(id: string): Promise<
  | {
      title: string;
      question?: string;
      fromAgent?: boolean;
      isApproval?: boolean;
      options: import('../channels/ask-question.js').NormalizedOption[];
      deferResolution?: boolean;
      platformId?: string;
    }
  | undefined
> {
  const db = getDb();
  // Always check host-owned approval tables before agent-owned pending_questions
  // so a colliding question row can never override an approval card's options.
  if (await hasTable(db, 'pending_approvals')) {
    const a = await db.get<{
      title: string;
      question: string;
      options_json: string;
      action: string;
      platform_id: string | null;
    }>('SELECT title, question, options_json, action, platform_id FROM pending_approvals WHERE approval_id = ?', id);
    if (a) {
      return a.title
        ? {
            title: a.title,
            question: a.question,
            isApproval: true,
            options: JSON.parse(a.options_json),
            ...(a.action === 'gateway_request' ? { deferResolution: true } : {}),
            ...(a.platform_id ? { platformId: a.platform_id } : {}),
          }
        : undefined;
    }
  }

  // Channel-registration + unknown-sender approvals persist the same render
  // metadata as pending_approvals — just SELECT and return.
  if (await hasTable(db, 'pending_channel_approvals')) {
    const c = await db.get<{ title: string; question: string; options_json: string }>(
      'SELECT title, question, options_json FROM pending_channel_approvals WHERE messaging_group_id = ?',
      id,
    );
    if (c) {
      return c.title
        ? { title: c.title, question: c.question, isApproval: true, options: JSON.parse(c.options_json) }
        : undefined;
    }
  }

  if (await hasTable(db, 'pending_sender_approvals')) {
    const s = await db.get<{ title: string; question: string; options_json: string }>(
      'SELECT title, question, options_json FROM pending_sender_approvals WHERE id = ?',
      id,
    );
    if (s) {
      return s.title
        ? { title: s.title, question: s.question, isApproval: true, options: JSON.parse(s.options_json) }
        : undefined;
    }
  }

  const q = await getPendingQuestion(id);
  // Only agent-asked questions land in pending_questions (delivery.ts).
  if (q)
    return { title: q.title, ...(q.question ? { question: q.question, fromAgent: true } : {}), options: q.options };

  return undefined;
}

/** Bind the delivered platform card after its approval row is durable. */
export async function bindPendingApprovalMessage(approvalId: string, messageId: string): Promise<void> {
  await getDb().run(
    'UPDATE pending_approvals SET platform_message_id = ? WHERE approval_id = ?',
    messageId,
    approvalId,
  );
}
