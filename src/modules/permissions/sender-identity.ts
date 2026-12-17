/**
 * Which user an inbound message is from: the rule behind users(id).
 *
 * A user id is `<channel>:<handle>`, where the handle is a platform id the
 * adapter vouches for. A display name is never a handle: names are chosen by
 * the sender, are not unique, and can contain anything, including a colon.
 *
 * Two content shapes reach the resolver:
 *  - Bridge (Chat SDK) messages carry an `author` object. The handle is
 *    `senderId`, else `author.userId`; nothing else. `sender` holds the name.
 *  - Native adapters put the handle in `senderId`. Adapters do not agree on
 *    what `sender` means (DeltaChat puts a display name there), so it is
 *    read only for WhatsApp, whose adapter sends the JID in `sender`, and
 *    only when it looks like one (has an '@').
 *
 * The handle is then namespaced with the event's own channel unless it already
 * carries that channel's prefix. A colon alone does not make a prefix: Teams
 * ids are natively `29:...`, and a handle of `telegram:42` arriving on Discord
 * is a Discord handle, stored as `discord:telegram:42`.
 *
 * The one exception is an event the host built for the operator
 * (`InboundEvent.hostOrigin`): its sender id is taken as given, so the
 * operator can speak as `cli:local` on any channel.
 */
import type { InboundEvent } from '../../channels/adapter.js';
import { namespacedUserId } from '../../platform-id.js';

/** Channels whose native adapter sends the handle in `sender`, not `senderId`. */
const SENDER_FIELD_IS_HANDLE = new Set(['whatsapp']);

export interface ResolvedSender {
  userId: string;
  displayName: string | null;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);

export function resolveSender(event: InboundEvent): ResolvedSender | null {
  let content: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(event.message.content);
    if (typeof parsed !== 'object' || parsed === null) return null;
    content = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const author =
    typeof content.author === 'object' && content.author !== null
      ? (content.author as Record<string, unknown>)
      : undefined;

  let handle: string | undefined;
  if (author) {
    handle = str(content.senderId) ?? str(author.userId);
  } else {
    // A WhatsApp JID always has an '@'; anything else in sender is a name.
    const jid = str(content.sender);
    handle =
      str(content.senderId) ?? (SENDER_FIELD_IS_HANDLE.has(event.channelType) && jid?.includes('@') ? jid : undefined);
  }
  if (!handle) return null;

  const displayName = str(content.senderName) ?? str(author?.fullName) ?? str(author?.userName) ?? null;

  return { userId: senderUserId(event, handle), displayName };
}

function senderUserId(event: InboundEvent, handle: string): string {
  // The operator names a full id of any channel; a bare handle still gets the
  // event's own prefix, as it always has.
  if (event.hostOrigin === true && handle.includes(':')) return handle;
  return namespacedUserId(event.channelType, handle);
}
