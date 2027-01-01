/**
 * Tell the agent when one of its messages could not be delivered.
 *
 * After MAX_DELIVERY_ATTEMPTS the delivery loop marks the outbound row failed
 * in the session DB, but the agent never learns about it and believes the
 * message was sent ("sent — check the DM") while the user never sees it. This
 * writes a system note into the session's inbound mailbox and wakes the
 * container so the agent knows.
 *
 * Bounded so a destination that fails every send can't loop
 * (note → wake → agent sends there again → fails → note): at most NOTE_CAP
 * notes per session and destination within NOTE_WINDOW_MS, and the last one
 * says that later failures there go unreported.
 *
 * The note names a fixed reason category, never the remote error text: that
 * text comes from the platform and would otherwise be read as a system
 * instruction. The full error stays in the host log.
 */
import { MissingChannelAdapterError } from './channels/channel-registry.js';
import { FAILURE_NOTICE_FIELD } from './failure-notice-field.js';
import { getDb, hasTable } from './db/connection.js';
import { getMessagingGroup, getMessagingGroupForOwnDestination } from './db/messaging-groups.js';
import { DeliveryTargetError, DeliveryUnconfirmedError } from './delivery-error.js';
import { GuardDenyError } from './guard/index.js';
import { log } from './log.js';
import type { OutboundMessage } from './mailbox/index.js';
import { notifyAgent } from './modules/approvals/primitive.js';
import type { Session } from './types.js';

const PREVIEW_CHARS = 120;
const NOTE_ID_PREFIX = 'delivery-failed-';
export const NOTE_CAP = 5;
export const NOTE_WINDOW_MS = 6 * 60 * 60 * 1000;

export type DeliveryFailureCategory = 'not_connected' | 'not_authorised' | 'rejected' | 'unconfirmed' | 'other';

const CATEGORY_TEXT: Record<DeliveryFailureCategory, string> = {
  not_connected: 'the destination is not connected (unknown chat, bot removed, or channel adapter not running)',
  not_authorised: 'this agent is not authorised to send there',
  rejected: 'the channel refused it or could not be reached',
  unconfirmed: 'the channel never confirmed the send',
  other: 'an unexpected error',
};

const NO_RESEND = 'Further sends to this destination are likely to fail as well: do not resend there.';
const MAY_PASS =
  'The cause may be temporary, so the destination may work again later. If the message itself was refused ' +
  '(too large, unsupported file), sending it again unchanged will fail again.';

const CATEGORY_ADVICE: Record<DeliveryFailureCategory, string> = {
  not_connected: NO_RESEND,
  not_authorised: NO_RESEND,
  rejected: MAY_PASS,
  unconfirmed: 'It may still have arrived, so sending it again could post it twice.',
  other: MAY_PASS,
};

function parseContent(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') return parsed as Record<string, unknown>;
  } catch {
    // Unparseable content: described generically.
  }
  return {};
}

/** False for rows whose failure the agent need not hear about, or hears about elsewhere. */
export function shouldNoticeDeliveryFailure(msg: Pick<OutboundMessage, 'kind' | 'content'>): boolean {
  if (msg.kind === 'system' || msg.kind === 'task_log') return false;
  const content = parseContent(msg.content);
  // The ask_user_question tool reports an undelivered card itself.
  if (content.type === 'ask_question') return false;
  if (content.operation === 'reaction') return false;
  // The runner's own error notice: never answer an error with an error.
  return content[FAILURE_NOTICE_FIELD] !== true;
}

export function classifyDeliveryFailure(
  msg: Pick<OutboundMessage, 'channelType'>,
  err: unknown,
): DeliveryFailureCategory {
  if (err instanceof DeliveryTargetError) return err.reason;
  if (err instanceof MissingChannelAdapterError) return 'not_connected';
  if (err instanceof GuardDenyError) return 'not_authorised';
  if (err instanceof DeliveryUnconfirmedError) return 'unconfirmed';
  // Agent-to-agent routing has no platform behind it.
  if (err instanceof Error && msg.channelType !== 'agent') return 'rejected';
  return 'other';
}

/**
 * The destination in the agent's own terms: the name it sends to. Never the
 * chat's title, which people in that chat can set.
 */
async function describeDestination(
  msg: Pick<OutboundMessage, 'channelType' | 'platformId'>,
  session: Session,
): Promise<string | null> {
  const { channelType, platformId } = msg;
  if (!channelType || !platformId) return channelType;

  let targetId: string | undefined = platformId;
  let isOriginChat = false;
  if (channelType !== 'agent') {
    // Same order as deliverMessage: the session's own chat first.
    const origin = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
    isOriginChat = origin?.channel_type === channelType && origin.platform_id === platformId;
    targetId = isOriginChat
      ? origin?.id
      : (await getMessagingGroupForOwnDestination(session.agent_group_id, channelType, platformId))?.id;
  }
  // Inlined SQL, as in delivery.ts: core doesn't depend on the agent-to-agent module.
  if (targetId && (await hasTable(getDb(), 'agent_destinations'))) {
    const row = await getDb().get<{ local_name: string }>(
      'SELECT local_name FROM agent_destinations WHERE agent_group_id = ? AND target_type = ? AND target_id = ? LIMIT 1',
      session.agent_group_id,
      channelType === 'agent' ? 'agent' : 'channel',
      targetId,
    );
    if (row) return `"${row.local_name}" (${channelType})`;
  }
  return isOriginChat ? `this session's own chat (${channelType})` : `${channelType} (${platformId})`;
}

export function deliveryFailureText(
  msg: Pick<OutboundMessage, 'id' | 'content'>,
  category: DeliveryFailureCategory,
  destination: string | null,
  lastNote = false,
): string {
  const content = parseContent(msg.content);
  const parts: string[] = [];
  const files = Array.isArray(content.files) ? content.files.filter((f): f is string => typeof f === 'string') : [];
  if (files.length > 0) parts.push(`file${files.length > 1 ? 's' : ''} ${files.join(', ')}`);
  if (typeof content.text === 'string' && content.text.trim()) {
    const text = content.text.trim().replace(/\s+/g, ' ');
    parts.push(`text "${text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text}"`);
  }
  if (typeof content.operation === 'string') parts.push(`${content.operation} operation`);
  const what = parts.length > 0 ? parts.join(' with ') : 'a message';
  const where = destination ? ` to ${destination}` : '';
  const outcome =
    category === 'unconfirmed' ? 'was NOT confirmed as delivered' : 'was NOT delivered after several attempts';

  return (
    `Delivery failed: your message${where} (${what}) ${outcome}. ` +
    `Reason: ${CATEGORY_TEXT[category]}. The host log has the details (message ${msg.id}). ` +
    CATEGORY_ADVICE[category] +
    (lastNote
      ? ' Failures keep happening there: for the next few hours, further ones will not be reported to you.'
      : '')
  );
}

/** Recent note times per `${sessionId}|${channelType}|${platformId}`. */
const recentNotes = new Map<string, number[]>();

/** Notes left for `key` after this one, or null when the cap is already reached. */
function takeNoteSlot(key: string, now: number): number | null {
  // Drop what has aged out everywhere, so destinations that went quiet don't pile up.
  for (const [k, times] of recentNotes) {
    const recent = times.filter((t) => now - t < NOTE_WINDOW_MS);
    if (recent.length > 0) recentNotes.set(k, recent);
    else recentNotes.delete(k);
  }
  const recent = recentNotes.get(key) ?? [];
  if (recent.length >= NOTE_CAP) return null;
  recentNotes.set(key, [...recent, now]);
  return NOTE_CAP - recent.length - 1;
}

/** Test seams. */
export function resetDeliveryFailureNoticeState(): void {
  recentNotes.clear();
}
export function trackedNoteDestinations(): number {
  return recentNotes.size;
}

/** Never throws. */
export async function noticeDeliveryFailure(msg: OutboundMessage, session: Session, err: unknown): Promise<void> {
  if (!shouldNoticeDeliveryFailure(msg)) return;
  const slotsLeft = takeNoteSlot(`${session.id}|${msg.channelType ?? ''}|${msg.platformId ?? ''}`, Date.now());
  if (slotsLeft === null) {
    log.warn('Delivery failure notice suppressed: too many for this destination', {
      messageId: msg.id,
      sessionId: session.id,
      channelType: msg.channelType,
      platformId: msg.platformId,
    });
    return;
  }
  try {
    const text = deliveryFailureText(
      msg,
      classifyDeliveryFailure(msg, err),
      await describeDestination(msg, session),
      slotsLeft === 0,
    );
    await notifyAgent(session, text, { id: `${NOTE_ID_PREFIX}${msg.id}`, failureNotice: true });
  } catch (noticeErr) {
    log.warn('Failed to notify agent of delivery failure', {
      messageId: msg.id,
      sessionId: session.id,
      err: noticeErr,
    });
  }
}
