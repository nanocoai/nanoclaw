/**
 * WhatsApp channel adapter (v2) — native Baileys v7 implementation.
 *
 * Implements ChannelAdapter directly (no Chat SDK bridge) using
 * @whiskeysockets/baileys 7.0.0-rc14 (pinned exactly in package.json).
 * Ports proven v1 infrastructure: getMessage fallback, outgoing queue,
 * group metadata cache, LID mapping, reconnection with backoff.
 *
 * LID handling: Baileys v7 provides participantAlt / remoteJidAlt on every
 * inbound message via extractAddressingContext, plus a real
 * signalRepository.lidMapping.getPNForLID API. The adapter always resolves
 * to phone JID (@s.whatsapp.net) before emitting to the router.
 *
 * Auth credentials persist in store/auth/. On first run:
 * - If WHATSAPP_PHONE_NUMBER is set → pairing code (printed to log)
 * - Otherwise → QR code (printed to log)
 * Subsequent restarts reuse the saved session automatically.
 */
import fs from 'fs';
import path from 'path';
// Named import (not default) — pino's .d.ts under NodeNext resolution
// exports `{ pino as default, pino }`, but the namespace/function merge at
// `declare namespace pino` + `declare function pino` makes the default
// resolve to `typeof pino` (the namespace type), which isn't callable.
// The named export resolves to the callable function.
import { pino } from 'pino';

import {
  makeWASocket,
  proto,
  Browsers,
  DisconnectReason,
  fetchLatestWaWebVersion,
  downloadMediaMessage,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  useMultiFileAuthState,
} from '@whiskeysockets/baileys';
import type { GroupMetadata, WAMessageKey, WAMessage, WASocket } from '@whiskeysockets/baileys';

import { isSafeAttachmentName } from '../attachment-safety.js';
import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { registerChannelAdapter } from './channel-registry.js';
import { normalizeOptions, type NormalizedOption } from './ask-question.js';
import type {
  ChannelAdapter,
  ChannelDefaults,
  ChannelSetup,
  ConversationInfo,
  InboundMessage,
  OutboundMessage,
} from './adapter.js';

/**
 * Waits between attempts when WhatsApp refuses a send on the delivery path.
 * The whole window (30s plus send time) stays inside the host's 60s delivery
 * deadline, so a refused message is never parked behind the session's later ones.
 * One delivery shares one set of waits, however many files it has.
 */
export const DELIVERY_SEND_RETRY_DELAYS_MS: readonly number[] = [2_000, 8_000, 20_000];

/**
 * A send WhatsApp refused for a reason that can clear on its own: Baileys'
 * prekey fetch answered `not-acceptable` (406), as it does while a recipient's
 * just-removed linked device is still in the cached device list. Anything else
 * (forbidden, bad jid, timeouts that may already have delivered) is not retried.
 */
export function isTransientRefusal(err: unknown): boolean {
  return err instanceof Error && (err.message === 'not-acceptable' || (err as { data?: unknown }).data === 406);
}

/**
 * Minimal TTL cache handed to Baileys as `userDevicesCache`, so the adapter can
 * drop cached device lists when a send is refused. Baileys' own default keeps
 * them for five minutes, which kept a removed device in every send's key fetch.
 */
export function createTtlCache(ttlMs: number, now: () => number = Date.now) {
  const entries = new Map<string, { value: unknown; expires: number }>();
  return {
    get<T>(key: string): T | undefined {
      const entry = entries.get(key);
      if (!entry) return undefined;
      if (entry.expires <= now()) {
        entries.delete(key);
        return undefined;
      }
      return entry.value as T;
    },
    set<T>(key: string, value: T): void {
      entries.set(key, { value, expires: now() + ttlMs });
    },
    del(key: string): void {
      entries.delete(key);
    },
    flushAll(): void {
      entries.clear();
    },
  };
}

/** Thrown when the socket dropped between attempts: nothing went out, so the caller queues for reconnect. */
export class DisconnectedDuringRetry extends Error {
  constructor(readonly lastError: unknown) {
    super('WhatsApp disconnected while retrying a send');
    this.name = 'DisconnectedDuringRetry';
  }
}

/**
 * A send that failed because the socket is down, so nothing went out and it
 * can wait for the reconnect without risk of going twice. Besides a drop
 * between attempts this is Baileys' `Connection Closed` (428), thrown before
 * the message is written. Baileys can close its socket up to 30s before it
 * reports `connection: 'close'`; until then the adapter still reads as
 * connected and every send fails this way.
 */
export function isConnectionDown(err: unknown): boolean {
  if (err instanceof DisconnectedDuringRetry) return true;
  return (err as { output?: { statusCode?: unknown } } | null)?.output?.statusCode === 428;
}

/**
 * Run `send`, retrying a transient refusal after each delay; rethrow any other
 * error at once, and the last refusal once the delays run out.
 *
 * A refused send must reach the host as an error: returning `undefined` makes
 * the host record the message as delivered.
 */
export async function sendWithRetry<T>(opts: {
  send: () => Promise<T>;
  isConnected: () => boolean;
  isRetryable?: (err: unknown) => boolean;
  delaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
}): Promise<T> {
  const delays = opts.delaysMs ?? DELIVERY_SEND_RETRY_DELAYS_MS;
  const isRetryable = opts.isRetryable ?? isTransientRefusal;
  const sleep =
    opts.sleep ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms).unref?.();
      }));
  for (let attempt = 0; ; attempt++) {
    try {
      return await opts.send();
    } catch (err) {
      if (attempt >= delays.length || !isRetryable(err)) throw err;
      opts.onRetry?.(err, attempt + 1, delays[attempt]);
      await sleep(delays[attempt]);
      if (!opts.isConnected()) throw new DisconnectedDuringRetry(err);
    }
  }
}

const baileysLogger = pino({ level: 'silent' });

/**
 * Fetch the latest WhatsApp Web version. Baileys' built-in
 * fetchLatestWaWebVersion scrapes sw.js which is aggressively
 * rate-limited (429). When it fails, Baileys falls back to a
 * hardcoded version that goes stale within weeks — WhatsApp
 * rejects connections with an expired buildHash (405 at Noise
 * layer). This fetches from wppconnect's version tracker as a
 * more reliable source, with Baileys' own fetch as fallback.
 */
async function resolveWaWebVersion(): Promise<[number, number, number]> {
  // 1. Try wppconnect version tracker (HTML scrape — no JSON API)
  try {
    const res = await fetch('https://wppconnect.io/whatsapp-versions/', {
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const html = await res.text();
      const match = html.match(/2\.3000\.(\d+)/);
      if (match) {
        const version: [number, number, number] = [2, 3000, Number(match[1])];
        log.info('Fetched WA Web version from wppconnect', { version });
        return version;
      }
    }
  } catch {
    // Fall through to Baileys' own fetch
  }

  // 2. Try Baileys' built-in fetch (scrapes sw.js — often 429'd)
  try {
    const { version } = await fetchLatestWaWebVersion({});
    if (version) {
      log.info('Fetched WA Web version from Baileys', { version });
      return version as [number, number, number];
    }
  } catch {
    // Fall through
  }

  throw new Error(
    'Could not fetch current WhatsApp Web version from any source. ' +
      'Baileys hardcodes a stale version that WhatsApp rejects (405). ' +
      'Check network connectivity to wppconnect.io and web.whatsapp.com.',
  );
}

const AUTH_DIR = path.join(process.cwd(), 'store', 'auth');
const GROUP_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
const GROUP_METADATA_CACHE_TTL_MS = 60_000; // 1 min for outbound sends
const SENT_MESSAGE_CACHE_MAX = 256;
const RECONNECT_DELAY_MS = 5000;
const PENDING_QUESTIONS_MAX = 64;
/**
 * Inbound media rides to the host as base64 in the message row, so it is capped
 * (as iMessage caps inline media). Larger files get the "could not be downloaded" note.
 */
const MAX_INBOUND_MEDIA_BYTES = 20 * 1024 * 1024;
/** Longest filename (bytes) the host can write; a longer one would drop the whole message. */
const MAX_ATTACHMENT_NAME_BYTES = 255;

/** Normalize an option label to a slash command: "Approve" → "/approve" */
function optionToCommand(option: string): string {
  return '/' + option.toLowerCase().replace(/\s+/g, '-');
}

type PendingQuestion = { questionId: string; options: NormalizedOption[] };
/**
 * What the host did with an answer, read loosely: this file is copied onto cores
 * of any age, and one from before click outcomes returns nothing (undefined).
 */
type AnswerOutcome = 'accepted' | 'refused' | 'closed' | 'ignored' | undefined;

/**
 * Answers a pending question from a "/option" reply. The host decides, once: the
 * chat hears the answer only once it is accepted. A refused answer, or one that
 * decided nothing, keeps the question open (WhatsApp has no private reply, so
 * nothing is posted). Undefined, at once, when the text answers no pending
 * question; else the host has the answer on return, and the promise is the rest.
 */
export function answerPendingQuestion(
  pendingQuestions: Map<string, PendingQuestion>,
  chatJid: string,
  text: string,
  sender: string,
  onAction: ChannelSetup['onAction'],
  confirm: (option: NormalizedOption) => Promise<unknown>,
): Promise<{ questionId: string; value: string; outcome: AnswerOutcome }> | undefined {
  const pending = pendingQuestions.get(chatJid);
  if (!pending || !text.startsWith('/')) return undefined;
  const cmd = text.trim().toLowerCase();
  const matched = pending.options.find((o) => optionToCommand(o.label) === cmd);
  if (!matched) return undefined;
  return (async () => {
    const result: unknown = await onAction(pending.questionId, matched.value, sender);
    const outcome = typeof result === 'string' ? (result as AnswerOutcome) : undefined;
    // A core from before click outcomes returns nothing: answered as before.
    const shown = outcome ?? 'accepted';
    // 'ignored' can mean the question is still pending, so only these close it.
    const closes = shown === 'accepted' || shown === 'closed';
    if (closes && pendingQuestions.get(chatJid) === pending) pendingQuestions.delete(chatJid);
    if (shown === 'accepted') await confirm(matched);
    return { questionId: pending.questionId, value: matched.value, outcome };
  })();
}

// --- Markdown → WhatsApp formatting ---

interface TextSegment {
  content: string;
  isProtected: boolean;
}

/** Split text into code-block-protected and unprotected regions. */
function splitProtectedRegions(text: string): TextSegment[] {
  const segments: TextSegment[] = [];
  const codeBlockRegex = /```[\s\S]*?```|`[^`\n]+`/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = codeBlockRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ content: text.slice(lastIndex, match.index), isProtected: false });
    }
    segments.push({ content: match[0], isProtected: true });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < text.length) {
    segments.push({ content: text.slice(lastIndex), isProtected: false });
  }

  return segments;
}

/** Apply WhatsApp-native formatting to an unprotected text segment. */
function transformForWhatsApp(text: string): string {
  // Order matters: italic before bold to avoid **bold** → *bold* → _bold_
  // 1. Italic: *text* (not **) → _text_
  text = text.replace(/(?<!\*)\*(?=[^\s*])([^*\n]+?)(?<=[^\s*])\*(?!\*)/g, '_$1_');
  // 2. Bold: **text** → *text*
  text = text.replace(/\*\*(?=[^\s*])([^*]+?)(?<=[^\s*])\*\*/g, '*$1*');
  // 3. Headings: ## Title → *Title*
  text = text.replace(/^#{1,6}\s+(.+)$/gm, '*$1*');
  // 4. Links: [text](url) → text (url)
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1 ($2)');
  // 5. Horizontal rules: --- / *** / ___ → stripped
  text = text.replace(/^(-{3,}|\*{3,}|_{3,})$/gm, '');
  return text;
}

// WhatsApp tags `@<phone-digits>` (5–15 digit local part — covers short test
// numbers up to ITU E.164 max). A leading `+` is accepted but stripped so
// the literal in text matches the digits in the JID — WhatsApp clients
// scan the rendered text for `@<digits>` and cross-reference it with the
// contextInfo.mentionedJid list to draw the bold/clickable tag.
const MENTION_RE = /(^|[^\w@+])@\+?(\d{5,15})(?!\d)/g;

/** Extract `@<digits>` mentions from text and normalize them. */
export function parseWhatsAppMentions(text: string): { text: string; mentions: string[] } {
  const mentions = new Set<string>();
  const out = text.replace(MENTION_RE, (_full, lead: string, digits: string) => {
    mentions.add(`${digits}@s.whatsapp.net`);
    return `${lead}@${digits}`;
  });
  return { text: out, mentions: [...mentions] };
}

/**
 * Convert Claude's markdown to WhatsApp-native formatting and extract any
 * `@<phone>` mentions. Code-block regions are passed through untouched so
 * phone-like sequences inside code aren't tagged.
 */
function formatWhatsApp(text: string): { text: string; mentions: string[] } {
  const segments = splitProtectedRegions(text);
  const mentions = new Set<string>();
  const out = segments
    .map(({ content, isProtected }) => {
      if (isProtected) return content;
      const transformed = transformForWhatsApp(content);
      const { text: withMentions, mentions: found } = parseWhatsAppMentions(transformed);
      for (const m of found) mentions.add(m);
      return withMentions;
    })
    .join('');
  return { text: out, mentions: [...mentions] };
}

/**
 * Subset of a normalized Baileys message content carrying the message
 * types that can host a `contextInfo.mentionedJid` array. Kept as a
 * structural type so the helper (and its tests) don't pull in the full
 * `proto.IMessage` shape just to construct fixtures.
 */
type MentionContextSource = {
  extendedTextMessage?: { contextInfo?: { mentionedJid?: string[] | null } | null } | null;
  imageMessage?: { contextInfo?: { mentionedJid?: string[] | null } | null } | null;
  videoMessage?: { contextInfo?: { mentionedJid?: string[] | null } | null } | null;
  documentMessage?: { contextInfo?: { mentionedJid?: string[] | null } | null } | null;
};

/**
 * Detect an explicit @-mention of the bot in a WhatsApp group message.
 * WhatsApp carries mentions in `contextInfo.mentionedJid` on the text +
 * caption-bearing message types. Matches against both the bot's phone
 * JID and LID — most modern clients emit the LID even when the human
 * typed a phone-number mention.
 *
 * Exported for unit testing. The inbound construction site calls this
 * to set `InboundMessage.isMention` for group messages (#2560). DMs are
 * unconditionally mentions and don't go through this helper.
 */
export function isBotMentionedInGroup(
  normalized: MentionContextSource,
  botPhoneJid: string | undefined,
  botLidUser: string | undefined,
): boolean {
  if (!botPhoneJid && !botLidUser) return false;
  const botLidJid = botLidUser ? `${botLidUser}@lid` : undefined;
  return collectMentionedJids(normalized).some((jid) => {
    if (!jid) return false;
    const bare = jid.split(':')[0];
    return bare === botPhoneJid || bare === botLidJid;
  });
}

function collectMentionedJids(normalized: MentionContextSource): string[] {
  return [
    ...(normalized.extendedTextMessage?.contextInfo?.mentionedJid ?? []),
    ...(normalized.imageMessage?.contextInfo?.mentionedJid ?? []),
    ...(normalized.videoMessage?.contextInfo?.mentionedJid ?? []),
    ...(normalized.documentMessage?.contextInfo?.mentionedJid ?? []),
  ];
}

/**
 * Whether the message carries any mention pill at all, for anyone.
 * Gates the typed-mention fallback below: when a pill exists, the `@`
 * text in the body belongs to whoever was pilled, and text-matching it
 * against the bot's names would false-fire on a group member whose
 * name matches the assistant's.
 */
export function hasMentionPills(normalized: MentionContextSource): boolean {
  return collectMentionedJids(normalized).length > 0;
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Fallback detection for typed @-mentions of the bot in a group (#3085).
 * Only the autocomplete pill carries `contextInfo.mentionedJid`, and the
 * pill can only target the bot's contact name — a user who types
 * `@<name>` and hits send produces plain text that
 * `isBotMentionedInGroup` can never match, so mention-mode wirings
 * silently ignore the message.
 *
 * Matches `@<assistant name>` and `@<bot phone number>` in the text,
 * case-insensitive. The boundaries deliberately diverge from the
 * chat-sdk `detectMention` shape (`@name\b`): its ASCII `\b` never
 * matches after a name ending in an accented or CJK letter (`@José`,
 * `@小助手`), and its missing leading guard false-fires on emails and
 * URL paths (`ethan@sprout.com`, `x.com/@sprout/...`). Here the
 * trailing boundary is Unicode-aware, and the char before `@` must not
 * be a letter, digit, `_`, `@`, `/`, or `.`.
 *
 * Known limitation: only the full name matches. Typing the first word
 * of a multi-word assistant name (`@Autónomos` for "Autónomos Expert")
 * does not count — matching name prefixes would false-fire too easily.
 *
 * Callers must gate this on `!hasMentionPills(...)` (see that helper)
 * and on dedicated mode: on a shared number the assistant's name in
 * text can be ordinary human conversation about the assistant.
 */
export function isBotTypedMention(text: string, assistantName: string, botPhoneJid: string | undefined): boolean {
  const botPhoneUser = botPhoneJid?.split('@')[0];
  return [assistantName, botPhoneUser]
    .filter((name): name is string => !!name)
    .some((name) => new RegExp(`(?<![\\p{L}\\p{N}_@/.])@${escapeRegex(name)}(?![\\p{L}\\p{N}_])`, 'iu').test(text));
}

/**
 * Compute `InboundMessage.isMention` for a WhatsApp message.
 *
 * Shared-number mode (operator's personal number): NOTHING is a mention.
 * DMs are addressed to the human, and a group tag of the owner's JID/LID
 * tags the human — treating either as a bot mention would auto-create
 * messaging groups and fire approval cards for ordinary human traffic.
 *
 * Dedicated mode (bot has its own number):
 *   - DMs are always mentions (router auto-engages on the bot's behalf).
 *   - Group messages are mentions only when the bot is explicitly tagged.
 *
 * Returns `true | undefined` rather than `true | false` because the
 * `InboundMessage` field is `isMention?: boolean` and downstream code
 * treats `undefined` differently than an explicit `false` (#2560).
 */
export function computeIsMention(shared: boolean, isGroup: boolean, botMentionedInGroup: boolean): true | undefined {
  if (shared) return undefined;
  if (!isGroup) return true;
  return botMentionedInGroup ? true : undefined;
}

/**
 * Normalize a tag of the bot's LID into `@<assistant name>` so mention text
 * matches name-pattern triggers. Dedicated mode only: on a shared number the
 * LID belongs to the human owner, and rewriting a friend's tag of the owner
 * into the assistant's name would make name-pattern wirings false-fire on
 * every such tag.
 */
export function rewriteBotLidMention(
  content: string,
  shared: boolean,
  botLidUser: string | undefined,
  assistantName: string,
): string {
  if (shared || !botLidUser || !content.includes(`@${botLidUser}`)) return content;
  return content.replace(`@${botLidUser}`, `@${assistantName}`);
}

/**
 * Append a visible note for media that failed to download, so the agent knows
 * something was sent rather than silently losing the attachment - or the whole
 * message, when an uncaptioned image would otherwise be dropped by the
 * empty-message guard. Returns `content` unchanged when nothing failed.
 */
export function appendMediaFailureNote(content: string, failures: string[]): string {
  if (failures.length === 0) return content;
  const note = failures.map((t) => `[${t} could not be downloaded]`).join(' ');
  return content ? `${content}\n${note}` : note;
}

/** An inbound attachment for the host to stage; see downloadInboundMedia. */
type InboundAttachment = {
  type: string;
  name: string;
  data: string;
  size: number;
  mimeType?: string;
  isVoiceNote?: boolean;
};

/** Map file extension to Baileys media message type. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function buildMediaMessage(data: Buffer, filename: string, ext: string, caption?: string): any {
  const imageExts = ['.jpg', '.jpeg', '.png', '.gif', '.webp'];
  const videoExts = ['.mp4', '.mov', '.avi', '.mkv'];
  const audioExts = ['.mp3', '.ogg', '.m4a', '.wav', '.aac', '.opus'];

  if (imageExts.includes(ext)) {
    return { image: data, caption, mimetype: `image/${ext.slice(1) === 'jpg' ? 'jpeg' : ext.slice(1)}` };
  }
  if (videoExts.includes(ext)) {
    return { video: data, caption, mimetype: `video/${ext.slice(1)}` };
  }
  if (audioExts.includes(ext)) {
    return { audio: data, mimetype: `audio/${ext.slice(1) === 'mp3' ? 'mpeg' : ext.slice(1)}` };
  }
  // Default: send as document
  return { document: data, fileName: filename, caption, mimetype: 'application/octet-stream' };
}

/**
 * Shared vs dedicated number mode. Only an explicit ASSISTANT_HAS_OWN_NUMBER=true
 * means the bot has its own number (dedicated); anything else — absent, empty,
 * 'false', any other string — means the bot rides the operator's personal
 * number (shared). Exported for unit testing the truth table.
 */
export function resolveSharedMode(assistantHasOwnNumber: string | undefined): boolean {
  return assistantHasOwnNumber !== 'true';
}

/**
 * Shared vs dedicated number changes every default, so the declaration is
 * computed once at module load from the adapter's own env:
 *  - shared (ASSISTANT_HAS_OWN_NUMBER unset/false): the operator's personal
 *    number. DMs and group tags address the human, not the bot ('never');
 *    groups engage on the agent's name ({name} pattern); auto-create stays
 *    'strict' so strangers DMing the human can never spawn agent state.
 *  - dedicated: a real bot number. Groups engage on platform mentions —
 *    'mention', NEVER 'mention-sticky': WhatsApp is non-threaded and sessions
 *    are never deleted, so sticky would mean engaged-forever.
 *
 * Exported for unit testing both mode literals.
 */
export function computeWhatsappDefaults(shared: boolean): ChannelDefaults {
  return shared
    ? {
        dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'strict' },
        group: { engageMode: 'pattern', engagePattern: '\\b{name}\\b', threads: false, unknownSenderPolicy: 'strict' },
        mentions: 'never',
      }
    : {
        dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'request_approval' },
        group: { engageMode: 'mention', threads: false, unknownSenderPolicy: 'request_approval' },
        mentions: 'platform',
      };
}

// Adapter-internal env: same .env keys as always (setup/channels/whatsapp.ts
// still writes them), but read here instead of imported from core config —
// shared-number handling is channel-local.
const waEnv = readEnvFile(['ASSISTANT_NAME', 'ASSISTANT_HAS_OWN_NUMBER']);
const ASSISTANT_NAME = waEnv.ASSISTANT_NAME || 'Andy';
const WHATSAPP_SHARED = resolveSharedMode(waEnv.ASSISTANT_HAS_OWN_NUMBER);
const WHATSAPP_DEFAULTS: ChannelDefaults = computeWhatsappDefaults(WHATSAPP_SHARED);

registerChannelAdapter('whatsapp', {
  factory: () => {
    const env = readEnvFile(['WHATSAPP_PHONE_NUMBER', 'WHATSAPP_ENABLED']);
    const phoneNumber = env.WHATSAPP_PHONE_NUMBER;
    const authDir = AUTH_DIR;

    // Skip if no existing auth, no phone number for pairing, and not explicitly enabled (QR mode)
    const hasAuth = fs.existsSync(path.join(authDir, 'creds.json'));
    if (!hasAuth && !phoneNumber && !env.WHATSAPP_ENABLED) return null;

    fs.mkdirSync(authDir, { recursive: true });

    // State
    let sock: WASocket;
    let connected = false;
    let shuttingDown = false;
    // Logged out, or the reconnect failed twice: nothing will open a connection before a restart.
    let gaveUp = false;
    let setupConfig: ChannelSetup;
    // Baileys' device-list cache, held here so a refused send can drop stale lists before retrying.
    const userDevicesCache = createTtlCache(5 * 60_000);

    // LID → phone JID mapping (WhatsApp's new ID system)
    const lidToPhoneMap: Record<string, string> = {};
    let botLidUser: string | undefined;
    let botPhoneJid: string | undefined;

    // Outgoing queue for messages sent while disconnected
    interface OutgoingText {
      jid: string;
      text: string;
      mentions?: string[];
      /** The question this text asks: answerable once it has gone out, not before. */
      question?: PendingQuestion;
    }
    const outgoingQueue: OutgoingText[] = [];
    let flushing = false;

    // Sent message cache for retry/re-encrypt requests
    const sentMessageCache = new Map<string, any>();

    // Group metadata cache with TTL
    const groupMetadataCache = new Map<string, { metadata: GroupMetadata; expiresAt: number }>();

    // Pending questions: chatJid → { questionId, options }
    // User replies with /approve, /reject, etc. to answer
    const pendingQuestions = new Map<string, PendingQuestion>();

    // Group sync tracking
    let lastGroupSync = 0;
    let groupSyncTimerStarted = false;

    // Chats already noted in the shared-mode once-per-chat debug log
    const sharedModeLoggedChats = new Set<string>();

    // First-connect promise
    let resolveFirstOpen: (() => void) | undefined;
    let rejectFirstOpen: ((err: Error) => void) | undefined;

    // Pairing code file for the setup skill to poll
    const pairingCodeFile = path.join(process.cwd(), 'store', 'pairing-code.txt');

    // --- Helpers ---

    function setLidPhoneMapping(lidUser: string, phoneJid: string): void {
      if (lidToPhoneMap[lidUser] === phoneJid) return;
      lidToPhoneMap[lidUser] = phoneJid;
      // Cached group metadata depends on participant IDs — invalidate
      groupMetadataCache.clear();
    }

    async function translateJid(jid: string, altJid?: string): Promise<string> {
      if (!jid.endsWith('@lid')) return jid;
      const lidUser = jid.split('@')[0].split(':')[0];

      // 1. Check local cache
      const cached = lidToPhoneMap[lidUser];
      if (cached) return cached;

      // 2. Use the alt JID from extractAddressingContext (v7 provides this
      //    on every inbound message as remoteJidAlt / participantAlt)
      if (altJid && !altJid.endsWith('@lid')) {
        const phoneJid = altJid.includes('@') ? altJid : `${altJid}@s.whatsapp.net`;
        setLidPhoneMapping(lidUser, phoneJid);
        log.info('Translated LID via alt JID', { lidJid: jid, phoneJid });
        return phoneJid;
      }

      // 3. Query Baileys v7 LID mapping store
      try {
        const pn = await sock.signalRepository.lidMapping.getPNForLID(jid);
        if (pn) {
          const phoneJid = `${pn.split('@')[0].split(':')[0]}@s.whatsapp.net`;
          setLidPhoneMapping(lidUser, phoneJid);
          log.info('Translated LID via signal repository', { lidJid: jid, phoneJid });
          return phoneJid;
        }
      } catch (err) {
        log.debug('Failed to resolve LID via signalRepository', { jid, err });
      }

      return jid;
    }

    async function getNormalizedGroupMetadata(jid: string): Promise<GroupMetadata | undefined> {
      if (!jid.endsWith('@g.us')) return undefined;

      const cached = groupMetadataCache.get(jid);
      if (cached && cached.expiresAt > Date.now()) return cached.metadata;

      // Return WhatsApp's native group metadata UNMODIFIED. Baileys uses this to
      // distribute the group sender-key; it also reads `addressingMode` from it.
      // For LID-addressed groups the participants must keep their native @lid ids
      // so they match addressingMode='lid'. Translating them to phone JIDs
      // (previous behavior) left addressingMode='lid' but pn-shaped participant
      // ids — an inconsistency that desynced sender-key distribution, so member
      // devices never received the key and group messages stuck on "waiting for
      // this message". DMs and phone-addressed (small) groups were unaffected.
      // The LID→phone translation for inbound sender routing happens separately.
      const metadata = await sock.groupMetadata(jid);
      groupMetadataCache.set(jid, {
        metadata,
        expiresAt: Date.now() + GROUP_METADATA_CACHE_TTL_MS,
      });
      return metadata;
    }

    async function syncGroupMetadata(force = false): Promise<void> {
      if (!force && lastGroupSync && Date.now() - lastGroupSync < GROUP_SYNC_INTERVAL_MS) {
        return;
      }
      try {
        log.info('Syncing group metadata from WhatsApp...');
        const groups = await sock.groupFetchAllParticipating();
        let count = 0;
        for (const [jid, metadata] of Object.entries(groups)) {
          if (metadata.subject) {
            setupConfig.onMetadata(jid, metadata.subject, true);
            count++;
          }
        }
        lastGroupSync = Date.now();
        log.info('Group metadata synced', { count });
      } catch (err) {
        log.error('Failed to sync group metadata', { err });
      }
    }

    async function flushOutgoingQueue(): Promise<void> {
      if (flushing || outgoingQueue.length === 0) return;
      flushing = true;
      try {
        log.info('Flushing outgoing message queue', { count: outgoingQueue.length });
        // One set of retry waits per chat, so a chat that refuses everything holds up the rest once.
        const waits = new Map<string, RetryWaits>();
        while (outgoingQueue.length > 0 && connected) {
          // Peek, so a send cut off by a disconnect keeps its place for the next flush. The host
          // already counts these as delivered, so a refusal is retried here; one refused every
          // time while connected is dropped, or it would stall the rest.
          const item = outgoingQueue[0];
          if (!waits.has(item.jid)) waits.set(item.jid, newRetryWaits());
          let used = sock;
          const send = () => {
            used = sock;
            return sendTextNow(item);
          };
          try {
            await sendRetryingRefusals(item.jid, send, waits.get(item.jid));
            outgoingQueue.shift();
            waits.delete(item.jid);
          } catch (err) {
            // The socket was replaced while this was failing, and its 'open' found this flush
            // already running: carry on here with the new one.
            if (sock !== used) continue;
            if (!connected || isConnectionDown(err)) break;
            outgoingQueue.shift();
            log.error('Queued WhatsApp message refused, dropped', { jid: item.jid, err });
          }
        }
      } finally {
        flushing = false;
      }
    }

    /**
     * Download media from an inbound message. The bytes go to the host as base64
     * `data`; the host's extractAttachmentFiles writes them into the session's
     * inbox/<message_id>/, the directory the container mounts, and sets localPath.
     * (The router fans a message out to sessions, so the adapter has no session dir.)
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async function downloadInboundMedia(
      msg: WAMessage,
      normalized: any,
    ): Promise<{
      attachments: InboundAttachment[];
      failures: string[];
    }> {
      const mediaTypes: Array<{ key: string; type: string; ext: string }> = [
        { key: 'imageMessage', type: 'image', ext: '.jpg' },
        { key: 'videoMessage', type: 'video', ext: '.mp4' },
        { key: 'audioMessage', type: 'audio', ext: '.ogg' },
        { key: 'documentMessage', type: 'document', ext: '' },
      ];
      const results: InboundAttachment[] = [];
      const failures: string[] = [];
      for (const { key, type: mediaType, ext } of mediaTypes) {
        if (!normalized[key]) continue;
        // Push-to-talk audio is a voice note: typed 'voice' as iMessage does, and
        // flagged for transcription modules that read isVoiceNote.
        const isVoiceNote = key === 'audioMessage' && normalized[key].ptt === true;
        const type = isVoiceNote ? 'voice' : mediaType;
        const declaredSize = Number(normalized[key].fileLength ?? 0);
        if (declaredSize > MAX_INBOUND_MEDIA_BYTES) {
          log.warn('Inbound media too large, not downloaded', { type, size: declaredSize, msgId: msg.key.id });
          failures.push(type);
          continue;
        }
        try {
          // Pass reuploadRequest so Baileys can ask WhatsApp to re-upload the
          // media when the direct CDN fetch fails or the media URL has expired
          // (common around reconnects). Without it, a "Failed to fetch stream"
          // is unrecoverable and the attachment is silently lost.
          const buffer = await downloadMediaMessage(
            msg,
            'buffer',
            {},
            { reuploadRequest: sock.updateMediaMessage, logger: baileysLogger },
          );
          // documentMessage.fileName is attacker-controlled and rides through
          // WhatsApp's E2E channel — Meta can't sanitize it server-side. Without
          // this guard, a `..`-laden fileName escapes the inbox on path.join.
          // The host checks it again where it writes; this keeps the typed fallback name.
          const rawFilename = normalized[key].fileName;
          const fallback = `${type}-${Date.now()}${ext}`;
          const filename =
            isSafeAttachmentName(rawFilename) && Buffer.byteLength(rawFilename) <= MAX_ATTACHMENT_NAME_BYTES
              ? rawFilename
              : fallback;
          if (rawFilename && filename !== rawFilename) {
            log.warn('Refused unsafe or over-long attachment filename', {
              rawFilename,
              replacement: filename,
            });
          }
          if (buffer.length > MAX_INBOUND_MEDIA_BYTES) {
            log.warn('Inbound media too large, dropped', { type, size: buffer.length, msgId: msg.key.id });
            failures.push(type);
            continue;
          }
          results.push({
            type,
            name: filename,
            data: buffer.toString('base64'),
            size: buffer.length,
            ...(normalized[key].mimetype && { mimeType: normalized[key].mimetype as string }),
            ...(isVoiceNote && { isVoiceNote }),
          });
          log.info('Media downloaded', { type, filename, size: buffer.length, msgId: msg.key.id });
        } catch (err) {
          log.warn('Failed to download media', { type, err });
          failures.push(type);
        }
      }
      return { attachments: results, failures };
    }

    async function sendTextNow({ jid, text, mentions, question }: OutgoingText): Promise<string | undefined> {
      const payload: { text: string; mentions?: string[] } = { text };
      if (mentions && mentions.length > 0) payload.mentions = mentions;
      const sent = await sock.sendMessage(jid, payload);
      if (sent?.key?.id && sent.message) {
        sentMessageCache.set(sent.key.id, sent.message);
        if (sentMessageCache.size > SENT_MESSAGE_CACHE_MAX) {
          const oldest = sentMessageCache.keys().next().value!;
          sentMessageCache.delete(oldest);
        }
      }
      // Only now: a chat has one open question, and registering one still in the queue would
      // let a reply to the question on screen answer the one nobody has seen.
      if (question) {
        pendingQuestions.set(jid, question);
        if (pendingQuestions.size > PENDING_QUESTIONS_MAX) {
          const oldest = pendingQuestions.keys().next().value!;
          pendingQuestions.delete(oldest);
        }
      }
      return sent?.key?.id ?? undefined;
    }

    /** The retry waits still unused; shared between sends that must fit one deadline. */
    interface RetryWaits {
      delaysMs: readonly number[];
    }
    const newRetryWaits = (): RetryWaits => ({ delaysMs: DELIVERY_SEND_RETRY_DELAYS_MS });

    /**
     * Retry a delivery-path send that WhatsApp refused. Each retry first drops
     * the cached device lists, so a linked device removed since the last
     * refresh stops being included in the prekey fetch.
     */
    function sendRetryingRefusals<T>(jid: string, send: () => Promise<T>, waits = newRetryWaits()): Promise<T> {
      return sendWithRetry({
        send,
        isConnected: () => connected,
        delaysMs: waits.delaysMs,
        onRetry: (err, attempt, delayMs) => {
          waits.delaysMs = waits.delaysMs.slice(1);
          userDevicesCache.flushAll();
          log.warn('WhatsApp send refused, retrying with fresh device lists', { jid, attempt, delayMs, err });
        },
      });
    }

    /** The in-memory queue dies with the process: during shutdown the host must keep the row. */
    function assertNotShuttingDown(): void {
      if (shuttingDown) throw new Error('WhatsApp adapter is shutting down; message left for redelivery');
    }

    /**
     * Queue a text for the host, which will record it as delivered: refused when no
     * reconnect will come to send it, during shutdown or once the adapter gave up.
     */
    function queueDelivery(item: OutgoingText): void {
      assertNotShuttingDown();
      if (gaveUp) throw new Error('WhatsApp is disconnected and will not reconnect until restarted or re-linked');
      queueForReconnect(item);
    }

    /** The host counts queued texts as delivered, so losing them must at least show in the log. */
    function reportLostQueue(reason: string): void {
      if (outgoingQueue.length === 0) return;
      log.error('Queued WhatsApp messages will not be sent', { reason, chats: outgoingQueue.map((item) => item.jid) });
    }

    /** Hold a text until the next `connection: 'open'` flushes it. */
    function queueForReconnect(item: OutgoingText): void {
      outgoingQueue.push(item);
      log.info('WA disconnected, message queued', { jid: item.jid, queueSize: outgoingQueue.length });
    }

    /**
     * Send for the host's delivery path: a refused send is retried, then thrown,
     * so the host retries and finally marks the row failed, never delivered.
     * Only a dropped or closing socket (not a shutdown) queues for reconnect.
     */
    async function sendForDelivery(item: OutgoingText, waits = newRetryWaits()): Promise<string | undefined> {
      if (!connected) {
        queueDelivery(item);
        return;
      }
      const used = sock;
      try {
        return await sendRetryingRefusals(item.jid, () => sendTextNow(item), waits);
      } catch (err) {
        if (isConnectionDown(err)) {
          // A send can hang on a dead socket until long after the reconnect. That 'open' has been
          // and gone, so nothing would flush the queue: send on the new socket instead.
          if (connected && sock !== used) return sendForDelivery(item, waits);
          // Straight to the queue: `connected` can still be true here, and another send would fail too.
          queueDelivery(item);
          return;
        }
        log.error('WhatsApp send failed', { jid: item.jid, err });
        throw err;
      }
    }

    async function sendRawMessage(jid: string, text: string, mentions?: string[]): Promise<string | undefined> {
      const item: OutgoingText = { jid, text, mentions };
      if (!connected) {
        queueForReconnect(item);
        return;
      }
      try {
        return await sendTextNow(item);
      } catch (err) {
        outgoingQueue.push(item);
        log.warn('Failed to send, message queued', { jid, err, queueSize: outgoingQueue.length });
        return undefined;
      }
    }

    // --- Socket creation ---

    async function connectSocket(): Promise<void> {
      // Lists cached before the drop may have gone stale while we were offline.
      userDevicesCache.flushAll();
      const { state, saveCreds } = await useMultiFileAuthState(authDir);

      const version = await resolveWaWebVersion();

      sock = makeWASocket({
        version,
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, baileysLogger),
        },
        printQRInTerminal: false,
        logger: baileysLogger,
        browser: Browsers.macOS('Chrome'),
        cachedGroupMetadata: async (jid: string) => getNormalizedGroupMetadata(jid),
        userDevicesCache,
        getMessage: async (key: WAMessageKey) => {
          // Check in-memory cache first (recently sent messages)
          const cached = sentMessageCache.get(key.id || '');
          if (cached) return cached;
          // Return empty message to prevent indefinite "waiting for this message"
          return proto.Message.create({});
        },
      });

      // Request pairing code only when there's no paired account yet.
      //
      // We can't use `state.creds.registered` here: Baileys 7.x doesn't
      // reliably flip that flag back to `true` after the post-pair stream
      // restart (statusCode 515). An already-paired socket would then see
      // `registered=false` and request a *new* pairing code 3s after the
      // restart, which the WhatsApp server rejects with 401 and the adapter
      // wipes the auth directory — re-pair from scratch every restart.
      //
      // `state.creds.me` is set as part of the QR / pairing-code handshake
      // and is the authoritative "this socket has an account" signal.
      if (phoneNumber && !state.creds.me) {
        setTimeout(async () => {
          try {
            const code = await sock.requestPairingCode(phoneNumber);
            log.info(`WhatsApp pairing code: ${code}`);
            log.info('Enter in WhatsApp > Linked Devices > Link with phone number');
            fs.writeFileSync(pairingCodeFile, code, 'utf-8');
          } catch (err) {
            log.error('Failed to request pairing code', { err });
          }
        }, 3000);
      }

      sock.ev.on('connection.update', (update) => {
        const { connection, lastDisconnect, qr } = update;

        if (qr && !phoneNumber) {
          // QR code auth — print to terminal
          (async () => {
            try {
              const QRCode = await import('qrcode');
              const qrText = await QRCode.toString(qr, { type: 'terminal' });
              log.info('WhatsApp QR code — scan with WhatsApp > Linked Devices:\n' + qrText);
            } catch {
              log.info('WhatsApp QR code (raw)', { qr });
            }
          })();
        }

        if (connection === 'close') {
          connected = false;
          const reason = (lastDisconnect?.error as { output?: { statusCode?: number } })?.output?.statusCode;
          // Don't auto-reconnect during shutdown — a parallel connectSocket()
          // initializes useMultiFileAuthState which can truncate creds.json
          // mid-write when the process exits, leaving a 0-byte creds file
          // and forcing a fresh QR pairing on next start.
          const shouldReconnect = !shuttingDown && reason !== DisconnectReason.loggedOut;

          log.info('WhatsApp connection closed', { reason, shouldReconnect, shuttingDown });

          if (shouldReconnect) {
            log.info('Reconnecting...');
            connectSocket().catch((err) => {
              log.error('Failed to reconnect, retrying in 5s', { err });
              setTimeout(() => {
                connectSocket().catch((err2) => {
                  gaveUp = true;
                  reportLostQueue('reconnect failed');
                  log.error('Reconnection retry failed', { err: err2 });
                });
              }, RECONNECT_DELAY_MS);
            });
          } else if (reason === DisconnectReason.loggedOut) {
            // Server-side logout (account unlinked, 401, etc.). Clear auth so
            // the next start prompts for a fresh pair — stale creds would
            // 401 again and risk WhatsApp's "can't link new devices now"
            // cooldown.
            gaveUp = true;
            reportLostQueue('logged out');
            log.info('WhatsApp logged out');
            try {
              fs.rmSync(authDir, { recursive: true, force: true });
              fs.mkdirSync(authDir, { recursive: true });
              log.info('WhatsApp auth cleared — set WHATSAPP_ENABLED=true and restart to re-link');
            } catch (err) {
              log.error('Failed to clear WhatsApp auth after logout', { err });
            }
            if (rejectFirstOpen) {
              rejectFirstOpen(new Error('WhatsApp logged out'));
              rejectFirstOpen = undefined;
              resolveFirstOpen = undefined;
            }
          } else {
            // Clean shutdown (shuttingDown=true) or a non-loggedOut disconnect
            // that won't auto-reconnect. KEEP AUTH — the next process boot
            // must be able to restore the session. Wiping here turned every
            // `systemctl restart` into a forced re-pair, which is catastrophic
            // when the bot phone is not in reach.
            log.info('WhatsApp adapter stopped (auth preserved)');
            if (rejectFirstOpen) {
              rejectFirstOpen(new Error('WhatsApp adapter shutdown'));
              rejectFirstOpen = undefined;
              resolveFirstOpen = undefined;
            }
          }
        } else if (connection === 'open') {
          connected = true;
          log.info('Connected to WhatsApp');

          // Clean up pairing code file after successful connection
          try {
            if (fs.existsSync(pairingCodeFile)) fs.unlinkSync(pairingCodeFile);
          } catch {
            /* ignore */
          }

          // Announce availability for presence updates
          sock.sendPresenceUpdate('available').catch((err) => {
            log.warn('Failed to send presence update', { err });
          });

          // Build LID → phone mapping from auth state
          if (sock.user) {
            const phoneUser = sock.user.id.split(':')[0];
            const lidUser = sock.user.lid?.split(':')[0];
            botPhoneJid = `${phoneUser}@s.whatsapp.net`;
            if (lidUser && phoneUser) {
              setLidPhoneMapping(lidUser, botPhoneJid);
              botLidUser = lidUser;
            }
          }

          // Flush queued messages
          flushOutgoingQueue().catch((err) => log.error('Failed to flush outgoing queue', { err }));

          // Group sync
          syncGroupMetadata().catch((err) => log.error('Initial group sync failed', { err }));
          if (!groupSyncTimerStarted) {
            groupSyncTimerStarted = true;
            setInterval(() => {
              syncGroupMetadata().catch((err) => log.error('Periodic group sync failed', { err }));
            }, GROUP_SYNC_INTERVAL_MS);
          }

          // Signal first open
          if (resolveFirstOpen) {
            resolveFirstOpen();
            resolveFirstOpen = undefined;
            rejectFirstOpen = undefined;
          }
        }
      });

      sock.ev.on('creds.update', saveCreds);

      // LID ↔ phone mapping updates (v7 replaces chats.phoneNumberShare)
      sock.ev.on('lid-mapping.update', ({ lid, pn }) => {
        const lidUser = lid?.split('@')[0].split(':')[0];
        if (lidUser && pn) {
          const phoneJid = pn.includes('@') ? pn : `${pn}@s.whatsapp.net`;
          setLidPhoneMapping(lidUser, phoneJid);
        }
      });

      // Inbound messages
      sock.ev.on('messages.upsert', async ({ messages }) => {
        for (const msg of messages) {
          try {
            if (!msg.message) continue;
            const normalized = normalizeMessageContent(msg.message);
            if (!normalized) continue;
            const rawJid = msg.key.remoteJid;
            if (!rawJid || rawJid === 'status@broadcast') continue;

            // Translate LID → phone JID using v7's alt JID from extractAddressingContext
            const chatJid = await translateJid(rawJid, msg.key.remoteJidAlt);

            const timestamp = new Date(Number(msg.messageTimestamp) * 1000).toISOString();
            const isGroup = chatJid.endsWith('@g.us');

            // Notify metadata for group discovery
            setupConfig.onMetadata(chatJid, undefined, isGroup);

            let content =
              normalized.conversation ||
              normalized.extendedTextMessage?.text ||
              normalized.imageMessage?.caption ||
              normalized.videoMessage?.caption ||
              '';

            // Normalize bot LID mention → assistant name for trigger matching
            // (dedicated mode only — see rewriteBotLidMention)
            content = rewriteBotLidMention(content, WHATSAPP_SHARED, botLidUser, ASSISTANT_NAME);

            // Download media attachments (images, video, audio, documents)
            const { attachments, failures } = await downloadInboundMedia(msg, normalized);

            // Skip empty protocol messages: no text, no downloaded
            // attachments, and no failed downloads to report.
            if (!content && attachments.length === 0 && failures.length === 0) continue;

            // Resolve sender: in groups, participant may be LID — use participantAlt
            const rawSender = msg.key.participant || msg.key.remoteJid || '';
            const sender = rawSender.endsWith('@lid')
              ? await translateJid(rawSender, msg.key.participantAlt)
              : rawSender;
            const senderName = msg.pushName || sender.split('@')[0];
            const fromMe = msg.key.fromMe || false;
            // Filter bot's own messages to prevent echo loops.
            // In self-chat (user messaging their own number), all messages have
            // fromMe=true — use sentMessageCache to distinguish bot echoes from
            // user-typed messages. For all other chats, the blanket fromMe
            // filter is correct since the user's phone messages shouldn't wake
            // the agent in third-party conversations.
            if (fromMe) {
              const isSelfChat = botPhoneJid && chatJid === botPhoneJid;
              if (!isSelfChat) continue;
              if (sentMessageCache.has(msg.key.id || '')) continue;
            }

            const isBotMessage = WHATSAPP_SHARED ? content.startsWith(`${ASSISTANT_NAME}:`) : false;

            // Check if this reply answers a pending question via slash command
            const voterName = msg.pushName || sender.split('@')[0];
            const answering = answerPendingQuestion(
              pendingQuestions,
              chatJid,
              content,
              sender,
              (...args) => setupConfig.onAction(...args),
              (option) => sendRawMessage(chatJid, `${option.selectedLabel} by ${voterName}`),
            );
            if (answering) {
              // Not awaited: the host may take its time, and the rest of this batch
              // (after a reconnect, every chat's buffered messages) must not wait.
              void answering.then(
                (answered) => log.info('Question answered', { ...answered, voterName }),
                (err: unknown) => log.error('Error answering a WhatsApp question', { err, chatJid }),
              );
              continue; // Don't forward this reply to the agent
            }

            // Detect explicit @-mentions of the bot in groups. Detail in
            // isBotMentionedInGroup(); short version is contextInfo.mentionedJid
            // on text + caption-bearing messages, matched against the bot's
            // phone JID and LID (#2560). Typed `@<name>` text never carries a
            // pill, so in dedicated mode fall back to text matching when the
            // message pills nobody (#3085).
            const botMentionedInGroup =
              isGroup &&
              (isBotMentionedInGroup(normalized, botPhoneJid, botLidUser) ||
                (!WHATSAPP_SHARED &&
                  !hasMentionPills(normalized) &&
                  isBotTypedMention(content, ASSISTANT_NAME, botPhoneJid)));

            const inbound: InboundMessage = {
              id: msg.key.id || `wa-${Date.now()}`,
              kind: 'chat',
              // Dedicated mode: DMs are addressed to the bot by definition.
              // Mark them as platform-confirmed mentions so the router
              // auto-creates an approval-required messaging_group when the
              // chat is unknown, instead of silently dropping. In groups,
              // only an explicit @-mention counts. Shared mode: never a
              // mention — DMs and tags address the human owner.
              isMention: computeIsMention(WHATSAPP_SHARED, isGroup, botMentionedInGroup),
              isGroup,
              content: {
                // Apply the media-failure note here, at the boundary, so the
                // raw `content` stays intact for the slash-command and
                // bot-message matching above.
                text: appendMediaFailureNote(content, failures),
                sender,
                senderName,
                ...(attachments.length > 0 && { attachments }),
                fromMe,
                isBotMessage,
                isGroup,
                chatJid,
              },
              timestamp,
            };

            // Discoverability for /debug: in shared mode nothing carries
            // isMention, so unknown chats never auto-create messaging groups
            // — traffic can look silently dropped. Note each chat once.
            if (WHATSAPP_SHARED && chatJid !== botPhoneJid && !sharedModeLoggedChats.has(chatJid)) {
              sharedModeLoggedChats.add(chatJid);
              log.debug('Shared-number mode: forwarding chat to router without isMention', {
                chatJid,
                isGroup,
              });
            }

            // WhatsApp doesn't use threads — threadId is null
            setupConfig.onInbound(chatJid, null, inbound);
          } catch (err) {
            log.error('Error processing incoming WhatsApp message', {
              err,
              remoteJid: msg.key?.remoteJid,
            });
          }
        }
      });
    }

    // --- ChannelAdapter implementation ---

    const adapter: ChannelAdapter = {
      name: 'whatsapp',
      channelType: 'whatsapp',
      supportsThreads: false,
      defaults: WHATSAPP_DEFAULTS,

      async setup(hostConfig: ChannelSetup) {
        setupConfig = hostConfig;

        // Connect and wait for first open
        await new Promise<void>((resolve, reject) => {
          resolveFirstOpen = resolve;
          rejectFirstOpen = reject;
          connectSocket().catch(reject);
        });

        log.info('WhatsApp adapter initialized');
      },

      async deliver(
        platformId: string,
        _threadId: string | null,
        message: OutboundMessage,
      ): Promise<string | undefined> {
        const content = message.content as Record<string, unknown>;

        // Ask question → text with slash command replies
        if (content.type === 'ask_question' && content.questionId && content.options) {
          const questionId = content.questionId as string;
          const title = content.title as string;
          const question = content.question as string;
          if (!title) {
            log.error('ask_question missing required title — skipping delivery', { questionId });
            return;
          }
          const options: NormalizedOption[] = normalizeOptions(content.options as never);

          const optionLines = options.map((o) => `  ${optionToCommand(o.label)}`).join('\n');
          const text = `*${title}*\n\n${question}\n\nReply with:\n${optionLines}`;
          return sendForDelivery({ jid: platformId, text, question: { questionId, options } });
        }

        // Reaction → emoji on a message
        if (content.operation === 'reaction' && content.messageId && content.emoji) {
          try {
            await sock.sendMessage(platformId, {
              react: {
                text: content.emoji as string,
                key: { remoteJid: platformId, id: content.messageId as string, fromMe: false },
              },
            });
          } catch (err) {
            log.debug('Failed to send reaction', { platformId, err });
          }
          return;
        }

        // Normal message (with optional file attachments)
        const text = (content.markdown as string) || (content.text as string);
        const hasFiles = message.files && message.files.length > 0;

        if (!text && !hasFiles) return;

        // Send file attachments (first file gets the caption, rest are captionless)
        const waits = newRetryWaits();
        if (hasFiles) {
          let captionUsed = false;
          let anyFileSent = false;
          let closedSocket: WASocket | undefined;
          assertNotShuttingDown();
          for (const file of message.files!) {
            let used = sock;
            try {
              const ext = path.extname(file.filename).toLowerCase();
              let caption: string | undefined;
              let captionMentions: string[] | undefined;
              if (!captionUsed && text) {
                const formatted = formatWhatsApp(text);
                caption = formatted.text;
                captionMentions = formatted.mentions.length > 0 ? formatted.mentions : undefined;
              }
              const mediaMsg = buildMediaMessage(file.data, file.filename, ext, caption);
              if (captionMentions) mediaMsg.mentions = captionMentions;
              const send = () => {
                used = sock;
                return sock.sendMessage(platformId, mediaMsg);
              };
              const sent = await sendRetryingRefusals(platformId, send, waits);
              if (sent?.key?.id && sent.message) {
                sentMessageCache.set(sent.key.id, sent.message);
              }
              anyFileSent = true;
              if (caption) captionUsed = true;
            } catch (err) {
              if (isConnectionDown(err)) closedSocket = used;
              log.error('Failed to send file', { platformId, filename: file.filename, err });
            }
          }
          // Nothing went out: throw before any text is sent, so the host retries the
          // whole message instead of recording it delivered without its files.
          // (A partial failure is only logged above: retrying would resend the files that went.)
          // Except when the connection is down and there is text: the host's tries run out in
          // seconds, so the text goes on to the reconnect queue below rather than being lost too.
          // Down now, that is: if it is back, the host's retry can send the files as well.
          const connectionDown = !connected || (closedSocket !== undefined && closedSocket === sock);
          if (!anyFileSent && !(connectionDown && text)) {
            throw new Error(`WhatsApp: none of ${message.files!.length} attachment(s) could be sent`);
          }
          if (captionUsed) return; // Text was sent as caption
        }

        if (text) {
          const { text: formatted, mentions } = formatWhatsApp(text);
          const prefixed = WHATSAPP_SHARED ? `${ASSISTANT_NAME}: ${formatted}` : formatted;
          // A refusal is thrown even when some file went out: the host's retry sends that
          // file twice, but swallowing it would lose the text with nobody told.
          return sendForDelivery({ jid: platformId, text: prefixed, mentions }, waits);
        }
      },

      async setTyping(platformId: string) {
        try {
          await sock.sendPresenceUpdate('composing', platformId);
        } catch (err) {
          log.debug('Failed to update typing status', { jid: platformId, err });
        }
      },

      async teardown() {
        shuttingDown = true;
        connected = false;
        reportLostQueue('shutdown');
        sock?.end(undefined);
        log.info('WhatsApp adapter shut down');
      },

      isConnected() {
        return connected;
      },

      async syncConversations(): Promise<ConversationInfo[]> {
        try {
          const groups = await sock.groupFetchAllParticipating();
          return Object.entries(groups)
            .filter(([, m]) => m.subject)
            .map(([jid, m]) => ({
              platformId: jid,
              name: m.subject,
              isGroup: true,
            }));
        } catch (err) {
          log.error('Failed to sync WhatsApp conversations', { err });
          return [];
        }
      },
    };

    return adapter;
  },
  defaults: WHATSAPP_DEFAULTS,
});
