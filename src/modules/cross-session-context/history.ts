/**
 * `ncl sessions history <session-id>` — the pull layer of cross-session
 * context: full-depth catch-up on another conversation after the push
 * layer's one-line ambient copies.
 *
 * Reads the target session's inbound messages_in + outbound messages_out
 * (both read-only; safe with a live container) merged chronologically.
 *
 * SCOPING: custom operations bypass the dispatcher's generic post-handler
 * scope filter, so this handler self-scopes like tasks.ts `ownSession` —
 * an agent caller asking about another group's session gets the same
 * "session not found" as a nonexistent id (no cross-group existence oracle).
 */
import { TIMEZONE } from '../../config.js';
import { getAgentGroup } from '../../db/agent-groups.js';
import { getSession } from '../../db/sessions.js';
import { withExistingMailboxSession } from '../../session-manager.js';
import { formatLocalStamp } from '../../timezone.js';
import type { CallerContext } from '../../cli/frame.js';
import { ECHO_CHANNEL_TYPE, ECHO_SIBLING_SURFACE, ECHO_TASK_SURFACE } from './config.js';

export const HISTORY_DEFAULT_LIMIT = 50;
/** Per-line text cap in the human pipe-separated rendering. */
export const HISTORY_TEXT_MAX_CHARS = 200;

/**
 * What a 'session-echo' row is. The agent never received it as a message here,
 * so unmarked it reads as one nobody answered:
 * - `delivered`: its own message, copied after another session delivered it;
 * - `earlier`: something it said earlier, seeded as catch-up context;
 * - `received`: a message that arrived in another session;
 * - `context`: a block a wake-context provider added.
 */
export type HistoryCopy = 'delivered' | 'earlier' | 'received' | 'context';

export interface HistoryRow {
  /** ISO-8601 UTC on the wire; the human renderer localizes. */
  timestamp: string;
  direction: 'in' | 'out';
  kind: string;
  sender: string;
  text: string;
  /** Present only on rows that are not messages this session received. */
  copy?: HistoryCopy;
}

function cell(value: string): string {
  // Keep the one-line-per-message format intact: newlines and pipes in
  // message text would shred downstream line/field parsing.
  return value.replace(/\s+/g, ' ').replace(/\|/g, '/').trim().slice(0, HISTORY_TEXT_MAX_CHARS);
}

/**
 * Read from what the echo writers store: `echo.surface`, and `self` on the
 * agent's own messages. Copies older than `self` carry the agent group's id as
 * their sender instead.
 */
function copyOf(raw: string, agentGroupId: string): HistoryCopy {
  let parsed: { self?: unknown; senderId?: unknown; echo?: { surface?: unknown } } | null;
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    parsed = null; // Not one of the writers' rows: context, never a message to answer.
  }
  const surface = parsed?.echo?.surface;
  if (surface === undefined) return 'context';
  if (parsed?.self !== true && parsed?.senderId !== agentGroupId) return 'received';
  // Only the delivery hook writes these two with `self`, once the message has gone out.
  return surface === ECHO_SIBLING_SURFACE || surface === ECHO_TASK_SURFACE ? 'delivered' : 'earlier';
}

function parseText(raw: string): { text: string; sender: string | null } {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const text =
      typeof parsed.text === 'string' && parsed.text.length > 0
        ? parsed.text
        : typeof parsed.action === 'string'
          ? `[${parsed.action}]`
          : '';
    return { text, sender: typeof parsed.sender === 'string' ? parsed.sender : null };
  } catch {
    return { text: raw, sender: null };
  }
}

/**
 * Handler for the sessions `history` custom operation. Returns the merged
 * transcript as structured rows (newest `limit`, chronological order) —
 * the frame `data`, so `--json` callers get real rows with ISO timestamps.
 * Human rendering (pipe lines, localized stamps, capped cells) lives in
 * `formatHistoryLines`, wired as the operation's `formatHuman`.
 */
export async function sessionHistory(args: Record<string, unknown>, ctx: CallerContext): Promise<HistoryRow[]> {
  const sessionId = typeof args.id === 'string' && args.id.length > 0 ? args.id : undefined;
  if (!sessionId) throw new Error('session id is required');
  const limitRaw = Number(args.limit ?? HISTORY_DEFAULT_LIMIT);
  const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.floor(limitRaw) : HISTORY_DEFAULT_LIMIT;

  const session = await getSession(sessionId);
  // Self-scope (see header): cross-group agents get "not found", never "forbidden".
  if (!session || (ctx.caller === 'agent' && session.agent_group_id !== ctx.agentGroupId)) {
    throw new Error(`session not found: ${sessionId}`);
  }

  const agentName = (await getAgentGroup(session.agent_group_id))?.name ?? 'agent';
  const rows: HistoryRow[] = [];

  const history = await withExistingMailboxSession(session.agent_group_id, session.id, (mailbox) => ({
    inbound: mailbox.getInboundHistory(limit),
    outbound: mailbox.getOutboundHistory(limit),
  }));

  if (history) {
    for (const r of history.inbound) {
      const { text, sender } = parseText(r.content);
      const copy = r.channelType === ECHO_CHANNEL_TYPE ? { copy: copyOf(r.content, session.agent_group_id) } : {};
      rows.push({ timestamp: r.timestamp, direction: 'in', kind: r.kind, sender: sender ?? '', text, ...copy });
    }
    for (const r of history.outbound) {
      const { text } = parseText(r.content);
      rows.push({ timestamp: r.timestamp, direction: 'out', kind: r.kind, sender: agentName, text });
    }
  }

  rows.sort((a, b) => (a.timestamp < b.timestamp ? -1 : a.timestamp > b.timestamp ? 1 : 0));
  return rows.slice(-limit);
}

/**
 * Human rendering: pipe-separated lines
 *   timestamp|direction(in/out)|kind|sender|text(first 200 chars)
 * with the timestamp in the install timezone (`timezone` injectable for
 * deterministic tests). A copy shows `copy-<what>` as its kind: that column
 * comes from the row, so nothing typed into a message can fake or hide it.
 * `--json` bypasses this and gets the raw rows.
 */
export function formatHistoryLines(rows: HistoryRow[], timezone: string = TIMEZONE): string {
  return rows
    .map(
      (r) =>
        `${formatLocalStamp(new Date(r.timestamp), timezone)}|${r.direction}|${r.copy ? `copy-${r.copy}` : r.kind}|${cell(r.sender)}|${cell(r.text)}`,
    )
    .join('\n');
}
