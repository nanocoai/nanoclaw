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
 *  - Native adapters put the handle in `senderId`. `sender` is never read as
 *    an id: adapters use it for a display name (DeltaChat) or, in WhatsApp
 *    adapters older than the one that sends `senderId`, for the JID. Messages
 *    held for approval under such an adapter are given a `senderId` by
 *    migration 028; a live message from one resolves to no user, and the
 *    host warns (see isOutdatedWhatsAppMessage).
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
    handle = str(content.senderId);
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

/**
 * A message from a WhatsApp adapter that predates `senderId`: the JID is only
 * in `sender`. Such a message resolves to no user, so the host warns that the
 * adapter needs refreshing (`/add-whatsapp`, or `/update-nanoclaw`).
 */
export function isOutdatedWhatsAppMessage(event: InboundEvent): boolean {
  if (event.channelType !== 'whatsapp') return false;
  try {
    const content = JSON.parse(event.message.content) as Record<string, unknown>;
    return str(content.senderId) === undefined && (str(content.sender)?.includes('@') ?? false);
  } catch {
    return false;
  }
}
