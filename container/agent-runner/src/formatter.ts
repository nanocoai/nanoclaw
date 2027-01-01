import { findByRouting } from './destinations.js';
import type { MessageInRow } from './db/messages-in.js';
import {
  formatLocalTime,
  formatLocalStamp,
  getTimezone,
  getTimezoneSource,
  normalizeStoredTimezone,
} from './timezone.js';
import './providers/index.js';
import './provider-contracts/index.js';
import { getProviderRuntimeContract } from './providers/provider-registry.js';
import { commandText, slashCommandName, withoutBotSuffix } from './slash-command.generated.js';

/**
 * channel_type marking cross-session context copies (accumulate fan-out from
 * the agent group's other sessions). Echo rows are ambient context only: they
 * never provide reply routing, never count as commands, and render as
 * <cross-session-context> blocks.
 */
export const SESSION_ECHO_CHANNEL = 'session-echo';

export function isSessionEcho(msg: MessageInRow): boolean {
  return msg.channel_type === SESSION_ECHO_CHANNEL;
}

/**
 * Content flag the runner sets on its own failure notices. The host passes
 * a2a content through unchanged, so the flag reaches the receiving agent and
 * a failure there sends no notice back (never answer an error with an error).
 */
export const FAILURE_NOTICE_FIELD = 'failureNotice';

/** Notice text when the provider gave no error of its own. */
export const GENERIC_FAILURE_NOTICE =
  "Sorry, something went wrong and I couldn't answer. Whoever runs this NanoClaw can look into it using the logs: https://docs.nanoclaw.dev/operate/troubleshooting#start-here";

export function isFailureNotice(msg: Pick<MessageInRow, 'content'>): boolean {
  try {
    return JSON.parse(msg.content)?.[FAILURE_NOTICE_FIELD] === true;
  } catch {
    return false;
  }
}

/**
 * Command categories for messages starting with '/'.
 * - admin: admin-only; the host router gates them on channel messages
 *   (src/command-gate.ts)
 * - filtered: silently drop (mark completed without processing)
 * - passthrough: pass raw to the agent (no XML wrapping)
 * - none: not a command — format normally
 */
export type CommandCategory = 'admin' | 'filtered' | 'passthrough' | 'none';

/** Commands the runner itself handles, whatever provider is active. */
const RUNNER_ADMIN_COMMANDS = ['/clear', '/upload-trace'];

interface CommandSets {
  admin: ReadonlySet<string>;
  filtered: ReadonlySet<string>;
}

const commandSetsByProvider = new Map<string, CommandSets>();

/**
 * The command lists for the ACTIVE provider: the runner's own commands plus
 * the native admin/filtered commands its contract declares. Another
 * registered contract's lists are never consulted — a session runs exactly
 * one provider. A provider without a contract contributes nothing.
 */
// What the formatter applied to every provider before runtime contracts
// existed. Only the contractless fallback reads these; a declared contract
// supplies its own lists.
const LEGACY_NATIVE_ADMIN_COMMANDS = ['/remote-control', '/compact', '/context', '/cost', '/files'];
const LEGACY_NATIVE_FILTERED_COMMANDS = ['/help', '/login', '/logout', '/doctor', '/config', '/start'];

function commandSets(providerName: string): CommandSets {
  const cached = commandSetsByProvider.get(providerName);
  if (cached) return cached;
  const contract = getProviderRuntimeContract(providerName);
  const sets: CommandSets = {
    // A provider with no contract keeps the lists the formatter hard-coded
    // before contracts existed, so a pre-contract payload sees no change.
    admin: new Set([...RUNNER_ADMIN_COMMANDS, ...(contract?.commands.nativeAdmin ?? LEGACY_NATIVE_ADMIN_COMMANDS)]),
    filtered: new Set(contract?.commands.nativeFiltered ?? LEGACY_NATIVE_FILTERED_COMMANDS),
  };
  commandSetsByProvider.set(providerName, sets);
  return sets;
}

export interface CommandInfo {
  category: CommandCategory;
  command: string; // the command name (e.g., '/clear')
  text: string; // full text; a command's `@botname` suffix is dropped
  senderId: string | null;
}

/**
 * Categorize a message as a command or not.
 * Only applies to chat/chat-sdk messages. `providerName` is the active
 * provider whose contract supplies the native command lists.
 *
 * The extracted `senderId` uses the namespaced user-id form
 * `<channel_type>:<raw>` (see src/cli/resources/users.ts). chat-sdk-bridge
 * serializes `author.userId` as a raw platform id with no prefix, so we
 * prefix it here. An id that already starts with its own channel's prefix
 * (native adapters that populate `senderId` directly) is left alone.
 */
export function categorizeMessage(msg: MessageInRow, providerName: string): CommandInfo {
  const text = commandText(msg.content);
  const senderId = extractSenderId(msg, parseContent(msg.content));

  // Cross-session echo rows are ambient copies of another conversation —
  // a copied "/clear" etc. must never execute here. Nor may a failure
  // notice whose error text happens to start with a slash.
  // The host gate names commands with the same parse (slash-command.generated.ts).
  const command = isSessionEcho(msg) || isFailureNotice(msg) ? null : slashCommandName(text);
  if (command === null) {
    return { category: 'none', command: '', text, senderId };
  }

  const dispatchText = withoutBotSuffix(text);
  const commands = commandSets(providerName);
  if (commands.admin.has(command)) {
    return { category: 'admin', command, text: dispatchText, senderId };
  }

  if (commands.filtered.has(command)) {
    return { category: 'filtered', command, text: dispatchText, senderId };
  }

  return { category: 'passthrough', command, text: dispatchText, senderId };
}

/**
 * Narrow check for /clear — the only command the runner handles directly.
 * All other command gating (filtered, admin) is done by the host router
 * before messages reach the container.
 */
export function isClearCommand(msg: MessageInRow): boolean {
  if (isSessionEcho(msg) || isFailureNotice(msg)) return false;
  // Exact name, never a prefix: the host gate only admin-checks '/clear'.
  return slashCommandName(commandText(msg.content)) === '/clear';
}

/**
 * True for any chat that needs the outer loop's command path: /clear plus
 * admin/passthrough slash commands the SDK can only dispatch when they are
 * a query's first input. Used by the follow-up poller to bail out and let
 * the outer loop reopen the query.
 */
export function isRunnerCommand(msg: MessageInRow, providerName: string): boolean {
  if (msg.kind !== 'chat' && msg.kind !== 'chat-sdk') return false;
  const cat = categorizeMessage(msg, providerName).category;
  return cat === 'admin' || cat === 'passthrough';
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function extractSenderId(msg: MessageInRow, content: any): string | null {
  // Mirrors the host resolver (src/modules/permissions/sender-identity.ts):
  // a display name is never an id, and only the message's own channel prefix
  // counts as a prefix (Teams ids are natively "29:..."). The host's
  // operator-origin exception is not visible here; this id is informational.
  const raw: string | null =
    (typeof content?.senderId === 'string' && content.senderId) ||
    (typeof content?.author?.userId === 'string' && content.author.userId) ||
    null;
  if (!raw) return null;
  if (!msg.channel_type) return raw;
  return raw.startsWith(`${msg.channel_type}:`) ? raw : `${msg.channel_type}:${raw}`;
}

/**
 * Routing context extracted from messages_in rows.
 * Copied to messages_out by default so responses go back to the sender.
 */
export interface RoutingContext {
  platformId: string | null;
  channelType: string | null;
  threadId: string | null;
  inReplyTo: string | null;
  /** Batch is a task run. One-door delivery: only an explicitly addressed tool
   *  delivers from a task session; final-text `<message to>` blocks are inert
   *  and the final text auto-appends to the series run log. */
  taskRun: boolean;
  /** Every non-echo row that woke this turn is a failure notice. */
  failureNoticeWake?: boolean;
}

/**
 * Extract routing context from a batch of messages.
 * Uses the routing fields of the first non-echo message that woke the turn:
 * accumulated context (trigger=0) rides along but never routes, and a
 * cross-session echo row must never decide where the reply goes (its routing
 * is NULL by contract, but even a malformed row with routing set is skipped).
 * Falls back to the first non-echo row, then the plain first row, if nothing
 * in the batch woke the turn. A batch that opens with a failure
 * notice routes by its first real waking message instead, so a failure
 * answers the requester, not the agent that failed.
 */
export function extractRouting(messages: MessageInRow[]): RoutingContext {
  const nonEcho = messages.filter((m) => !isSessionEcho(m));
  const waking = nonEcho.filter((m) => m.trigger !== 0);
  // Reply where the turn was woken: accumulated context rides along but
  // never routes, and a failure notice yields to a real message.
  const first = waking.find((m) => !isFailureNotice(m)) ?? waking[0] ?? nonEcho[0] ?? messages[0];
  return {
    platformId: first?.platform_id ?? null,
    channelType: first?.channel_type ?? null,
    threadId: first?.thread_id ?? null,
    inReplyTo: first?.id ?? null,
    // Echo rows riding along with a task must not disable one-door delivery:
    // taskRun as long as at least one task row and no non-task/non-echo row.
    taskRun: messages.some((m) => m.kind === 'task') && messages.every((m) => m.kind === 'task' || isSessionEcho(m)),
    // Accumulated trigger=0 context rides along but did not wake the turn.
    failureNoticeWake: waking.length > 0 && waking.every(isFailureNotice),
  };
}

/**
 * Format a batch of messages_in rows into a prompt string.
 *
 * Label the session's timezone explicitly. An unknown zone still needs a
 * working clock for message timestamps, but must not imply a user preference.
 *
 * Strips routing fields — the agent never sees platform_id, channel_type, thread_id.
 */
export function formatMessages(messages: MessageInRow[]): string {
  const timezone = getTimezoneSource() === 'unknown' ? 'unknown' : getTimezone();
  const header = `<context timezone="${escapeXml(timezone)}" />\n`;
  if (messages.length === 0) return header;

  // Group by kind
  const chatMessages = messages.filter((m) => m.kind === 'chat' || m.kind === 'chat-sdk');
  const taskMessages = messages.filter((m) => m.kind === 'task');
  const webhookMessages = messages.filter((m) => m.kind === 'webhook');
  const systemMessages = messages.filter((m) => m.kind === 'system');

  const parts: string[] = [];

  if (chatMessages.length > 0) {
    parts.push(formatChatMessages(chatMessages));
  }
  if (taskMessages.length > 0) {
    parts.push(...taskMessages.map(formatTaskMessage));
  }
  if (webhookMessages.length > 0) {
    parts.push(...webhookMessages.map(formatWebhookMessage));
  }
  if (systemMessages.length > 0) {
    parts.push(...systemMessages.map(formatSystemMessage));
  }

  return header + parts.join('\n\n');
}

function formatChatMessages(messages: MessageInRow[]): string {
  // Each `<message id="..." from="...">...</message>` block is self-contained;
  // concatenating them reads to the agent as a sequence of distinct messages.
  // Earlier revisions wrapped multi-message batches in an outer `<messages>`
  // envelope, but the Claude Agent SDK responded to that shape with a
  // synthetic stub (`model: "<synthetic>"`, `content: "No response
  // requested."`) instead of calling the API — see #2555 for the full trace.
  // The fix is simply to drop the wrapper; the single-message path (which
  // already worked) is now just the N=1 case of the same code.
  return messages.map(formatSingleChat).join('\n');
}

function formatSingleChat(msg: MessageInRow): string {
  if (isSessionEcho(msg)) return formatEchoMessage(msg);
  const content = parseContent(msg.content);
  const sender = content.sender || content.author?.fullName || content.author?.userName || 'Unknown';
  const time = formatLocalTime(msg.timestamp, getTimezone());
  const text = content.text || '';
  const idAttr = msg.seq != null ? ` id="${msg.seq}"` : '';
  const replyAttr = content.replyTo?.id ? ` reply_to="${escapeXml(String(content.replyTo.id))}"` : '';
  const replyPrefix = formatReplyContext(content.replyTo);
  const linksSuffix = formatLinks(content.links, text);
  const attachmentsSuffix = formatAttachments(content.attachments);
  const appContextSuffix = formatAppContext(content.app_context);

  const fromAttr = originAttr(msg);

  return `<message${idAttr}${fromAttr} sender="${escapeXml(sender)}" time="${escapeXml(time)}"${replyAttr}>${replyPrefix}${escapeXml(text)}${linksSuffix}${attachmentsSuffix}${appContextSuffix}</message>`;
}

/**
 * Render a cross-session context copy. No id/reply_to attributes — echo rows
 * are ambient context, not addressable messages. `from` is the human label of
 * the source conversation (e.g. "#Pixel room", "DM with Gavriel") written by
 * the host at fan-out time; content.text is already truncated host-side.
 */
function formatEchoMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const block = formatContextBlock(content.block, msg.timestamp);
  if (block) return block;
  const label = content.echo?.label || 'another conversation';
  // `self` marks the agent's own post; the host sets it in backfill and the outbound fan.
  const sender = content.self ? 'you' : content.sender || 'Unknown';
  const time = formatLocalStamp(new Date(msg.timestamp), getTimezone());
  // Timeline rows are the conversation's own preceding history — FIRST-CLASS
  // context this thread continues from, unlike cross-session-context ambient
  // echoes from other live surfaces which must never be acted on in-place.
  // dm-timeline = a DM's timeline; channel-timeline = a group conversation's
  // (per-thread groups).
  if (content.echo?.surface === 'dm-timeline' || content.echo?.surface === 'channel-timeline') {
    const tag = content.echo.surface === 'channel-timeline' ? 'channel-history' : 'dm-history';
    return `<${tag} sender="${escapeXml(sender)}" time="${escapeXml(time)}">${escapeXml(content.text || '')}</${tag}>`;
  }
  return `<cross-session-context from="${escapeXml(label)}" sender="${escapeXml(sender)}" time="${escapeXml(time)}">${escapeXml(content.text || '')}</cross-session-context>`;
}

/** Element names a context block may use: nothing that could close or open other markup. */
const CONTEXT_BLOCK_TAG = /^[a-z][a-z-]{0,39}$/;

interface ContextBlockContent {
  tag?: unknown;
  about?: unknown;
  lines?: Array<{ sender?: string; time?: string; text?: string; self?: boolean }>;
}

/**
 * Render a host-written context block (one row, many lines) as
 * `<tag about="...">` with one line element per line. The block says what it
 * holds in `about`, so no block needs its own branch here. Null when the row
 * carries no valid block.
 */
function formatContextBlock(block: ContextBlockContent | undefined, fallbackTime: string): string | null {
  if (!block || typeof block.tag !== 'string' || !CONTEXT_BLOCK_TAG.test(block.tag) || !Array.isArray(block.lines)) {
    return null;
  }
  const lines = block.lines.map((line) => {
    const sender = line.self ? 'you' : String(line.sender || 'Unknown');
    const time = formatLocalStamp(new Date(line.time ?? fallbackTime), getTimezone());
    return `<line sender="${escapeXml(sender)}" time="${escapeXml(time)}">${escapeXml(String(line.text ?? ''))}</line>`;
  });
  const about = typeof block.about === 'string' ? block.about : '';
  return `<${block.tag} about="${escapeXml(about)}">\n${lines.join('\n')}\n</${block.tag}>`;
}

/**
 * Build a ` from="destination_name"` attribute string from a message's routing
 * fields. Shared by all formatters so the agent always knows where a message
 * originated — critical for explicit addressing.
 */
function originAttr(msg: MessageInRow): string {
  const fromDest = findByRouting(msg.channel_type, msg.platform_id);
  if (fromDest) return ` from="${escapeXml(fromDest.name)}"`;
  if (msg.channel_type || msg.platform_id) {
    return ` from="unknown:${escapeXml(msg.channel_type || '')}:${escapeXml(msg.platform_id || '')}"`;
  }
  return '';
}

function formatTaskMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const from = originAttr(msg);
  const pinned = normalizeStoredTimezone(content.scheduleTimezone);
  const timezone = pinned ?? getTimezone();
  const zoneAttr = pinned ? ` timezone="${escapeXml(pinned)}"` : '';
  const time = formatLocalTime(msg.process_after ?? msg.timestamp, timezone);
  const currentTime = new Date().toLocaleString('en-US', {
    timeZone: timezone,
    dateStyle: 'full',
    timeStyle: 'short',
  });
  const parts: string[] = [];
  if (content.scriptOutput) {
    parts.push('Script output:', jsonForBlock(content.scriptOutput, 2), '');
  }
  // Only '<' can close the block. Prompts often hold shell commands and URLs,
  // so '&', '>' and '"' must reach the agent unchanged.
  parts.push('Instructions:', stripLegacyTaskContract(content.prompt || '').replace(/</g, '&lt;'));
  return `<task${from}${zoneAttr} time="${escapeXml(time)}" current_time="${escapeXml(currentTime)}">${parts.join('\n')}</task>`;
}

const LEGACY_TASK_CONTRACT_MARKERS = [
  '\n\n[A task serves the user two separate ways —',
  '\n\n[Task delivery contract:',
];

/**
 * PR #2981 persisted its generated delivery contract inside each task prompt.
 * New sessions receive the contract from their runtime system prompt instead.
 * Strip only a known generated suffix, at read time, so existing task rows stay
 * compatible without a session-DB migration or contradictory model guidance.
 */
export function stripLegacyTaskContract(prompt: string): string {
  if (!prompt.trimEnd().endsWith(']')) return prompt;

  let contractStart = -1;
  for (const marker of LEGACY_TASK_CONTRACT_MARKERS) {
    contractStart = Math.max(contractStart, prompt.lastIndexOf(marker));
  }
  return contractStart >= 0 ? prompt.slice(0, contractStart).trimEnd() : prompt;
}

function formatWebhookMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const source = content.source || 'unknown';
  const event = content.event || 'unknown';
  const from = originAttr(msg);
  return `<webhook${from} source="${escapeXml(source)}" event="${escapeXml(event)}">${jsonForBlock(content.payload || content, 2)}</webhook>`;
}

function formatSystemMessage(msg: MessageInRow): string {
  const content = parseContent(msg.content);
  const from = originAttr(msg);
  return `<system_response${from} action="${escapeXml(content.action || 'unknown')}" status="${escapeXml(content.status || 'unknown')}">${jsonForBlock(content.result || null)}</system_response>`;
}

/**
 * Render the quoted original inside the <message> body.
 *
 * Matches v1 format (src/v1/router.ts:10-18): `<quoted_message from="X">Y</quoted_message>`.
 * Requires BOTH sender and text — if only id is present the reply_to attribute
 * on the parent <message> carries the link without an inline preview.
 *
 * No truncation here (v1 didn't truncate).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatReplyContext(replyTo: any): string {
  if (!replyTo) return '';
  const sender = replyTo.sender;
  const text = replyTo.text;
  if (!sender || !text) return '';
  return `\n  <quoted_message from="${escapeXml(sender)}">${escapeXml(text)}</quoted_message>\n`;
}

/**
 * Render agent-mode app context — the entities the user was viewing when
 * they sent this message (content.app_context = { entities: [{ type, id },
 * …] }, attached by the chat-sdk bridge). One compact line inside the
 * message block; malformed/empty context renders nothing.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatAppContext(appContext: any): string {
  if (!appContext || !Array.isArray(appContext.entities)) return '';
  const items = appContext.entities
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .filter((e: any) => typeof e?.type === 'string' && e.type && typeof e?.id === 'string' && e.id)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .map((e: any) => `${e.type} ${e.id}`);
  if (items.length === 0) return '';
  return `\n(viewing: ${escapeXml(items.join(', '))})`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatLinks(links: any[] | undefined, text: string): string {
  if (!Array.isArray(links) || links.length === 0) return '';
  const urls = [
    ...new Set(
      links.flatMap((link) =>
        typeof link?.url === 'string' && link.url && !text.includes(link.url) ? [link.url] : [],
      ),
    ),
  ];
  return urls.length === 0 ? '' : `\n${urls.map((url) => `[link: ${escapeXml(url)}]`).join('\n')}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatAttachments(attachments: any[] | undefined): string {
  if (!Array.isArray(attachments) || attachments.length === 0) return '';
  const parts = attachments.map((a) => {
    const name = a.name || a.filename || 'attachment';
    const type = String(a.type || 'file');
    const localPath = a.localPath ? `/workspace/${a.localPath}` : '';
    const url = a.url || '';
    if (localPath) {
      return `[${escapeXml(type)}: ${escapeXml(name)} — saved to ${escapeXml(localPath)}]`;
    }
    return url
      ? `[${escapeXml(type)}: ${escapeXml(name)} (${escapeXml(url)})]`
      : `[${escapeXml(type)}: ${escapeXml(name)}]`;
  });
  return '\n' + parts.join('\n');
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function parseContent(json: string): any {
  try {
    return JSON.parse(json);
  } catch {
    return { text: json };
  }
}

function escapeXml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * JSON embedded in a prompt block. '<' only ever occurs inside JSON strings,
 * where `<` is an equivalent escape — so the payload cannot close its
 * block and stays valid, readable JSON.
 */
function jsonForBlock(value: unknown, space?: number): string {
  return JSON.stringify(value, null, space).replace(/</g, '\\u003c');
}

/**
 * Strip `<internal>...</internal>` blocks from agent output, then trim.
 * Ported from v1 (src/v1/router.ts:25-27). Used to remove the agent's
 * own scratchpad/reasoning before a reply goes out over a channel.
 */
export function stripInternalTags(text: string): string {
  return text.replace(/<internal>[\s\S]*?<\/internal>/g, '').trim();
}
