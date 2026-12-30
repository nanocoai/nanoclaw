/**
 * Slack channel adapter (v2) — uses Chat SDK bridge.
 * Self-registers on import.
 *
 * Socket Mode opt-in: set SLACK_APP_TOKEN (xapp-…) to receive events over an
 * outbound WebSocket instead of an inbound HTTPS webhook.
 *
 * Additional bot identities in the same workspace: set
 * SLACK_INSTANCES=<name>[,<name>…] plus a per-instance token set
 * (SLACK_BOT_TOKEN_<NAME> / SLACK_APP_TOKEN_<NAME> /
 * SLACK_SIGNING_SECRET_<NAME>; name uppercased, dashes → underscores). Each
 * name registers under the `slack-<name>` instance key through the same
 * createSlackBridge factory as the default app — no mirrored construction.
 * channelType stays 'slack' either way, so user ids, formatting, container
 * config, and the wiring-defaults declaration are shared across instances.
 */
import { createSlackAdapter, type SlackAdapter } from '@chat-adapter/slack';
import type { ChatInstance, WebhookOptions } from 'chat';

import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import type { ChannelAdapter, ChannelDefaults } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerChannelAdapter } from './channel-registry.js';
import { setSlackAuthorIsBotResolver } from './slack-a2a-guard.js';
import { slackRawTextExtractor } from './slack-raw-text.js';

/**
 * Dedicated bot app on a threaded platform. group threads:true keeps
 * mention-sticky bounded — engagement sticks per-thread, not forever.
 * dm.threads:false is a deliberate policy choice, not a capability limit:
 * Slack users can open sub-threads inside a DM, but by default the agent
 * replies top-level and all DM sub-threads collapse into the one DM session.
 * This declaration owns that judgment (it used to be hardcoded router
 * behavior); operators who want in-thread DM replies override per wiring
 * with `--threads true`.
 *
 * Agent-DM anchors (the settled Slack DM shape) — creation-time stamps, so
 * they apply to wirings/rows created from this declaration onward and never
 * flip existing installs:
 * - dm.sessionMode 'per-thread': Slack's agent-mode DM surface materializes
 *   a thread per conversation, so a new DM wiring roots a session per thread.
 *   resolveWiringDefaults derives the threads=1 stamp from this at creation
 *   (per-thread sessions structurally require honored thread ids — no
 *   separate field to declare). The live inherit value dm.threads stays
 *   false, so wirings created earlier (threads column NULL) keep collapsing
 *   DM sub-threads into the one DM session.
 * - dm.unknownSenderPolicy 'decline_notify': an unknown DM sender gets a
 *   polite decline and the owner a one-line FYI — no approval card; access
 *   grants stay explicit (`ncl members add`). A deliberate, reviewed default
 *   change for Slack DM rows auto-created after this lands.
 */
export const SLACK_DEFAULTS: ChannelDefaults = {
  dm: {
    engageMode: 'pattern',
    engagePattern: '.',
    threads: false,
    sessionMode: 'per-thread',
    unknownSenderPolicy: 'decline_notify',
  },
  group: {
    engageMode: 'mention-sticky',
    threads: true,
    // D29: group conversations are per-thread too — Slack channels
    // materialize a thread per top-level message, and ambient context
    // (same-mg fan + channel-timeline backfill) is the continuity layer.
    // Creation-time stamp like dm.sessionMode; existing wirings never flip.
    // Canvas-comment shadow channels deliberately stay shared (wired
    // explicitly in room-canvas, the documented D29 exception).
    sessionMode: 'per-thread',
    unknownSenderPolicy: 'request_approval',
  },
  mentions: 'platform',
};

/**
 * Slack caps markdown at 12,000 characters and the adapter doesn't split, so
 * longer replies failed every retry. The 2,000 gap covers what the adapter adds
 * after our split: each `@name` resolved to `<@U…>` grows ~10 characters, so a
 * part with ~200 resolved mentions can still fail.
 */
export const SLACK_MAX_TEXT_LENGTH = 10_000;

/**
 * Classify a Slack conversation for consumers that render it to a human
 * (e.g. approval cards): a 1:1 DM, a group DM (MPDM), or a channel. Channels
 * resolve their name; MPDMs resolve their human participants through the
 * calling bot's own authenticated client. Returns null when the Slack API
 * can't classify the conversation (network failure, missing scope) so the
 * caller falls through to its generic rendering.
 */
export async function resolveSlackConversation(
  slackAdapter: SlackAdapter,
  platformId: string,
): Promise<{
  type: 'direct' | 'group_dm' | 'channel';
  name: string | null;
  participantNames?: string[];
  participantIds?: string[];
} | null> {
  const channelId = platformId.replace(/^slack:/, '').split(':')[0];
  if (channelId.startsWith('D')) return { type: 'direct', name: null };

  try {
    const info = await slackAdapter.fetchThread(`slack:${channelId}`);
    const channel = (info.metadata as { channel?: { is_mpim?: boolean } }).channel;
    if (!channel?.is_mpim) return { type: 'channel', name: info.channelName ?? null };

    try {
      const { members = [] } = await slackAdapter.webClient.conversations.members({
        channel: channelId,
        limit: 100,
      });
      const users = await Promise.all(members.map((id) => slackAdapter.getUser(id)));
      // participantIds (raw Slack "U…" ids) MUST stay parallel to
      // participantNames — same length, same order. A consumer pairing the
      // two arrays positionally (e.g. to exclude one participant by id)
      // breaks silently if a member is filtered from only ONE array (bot,
      // failed profile lookup). Both arrays are therefore projected from a
      // single filtered list: bots and members whose profile lookup failed
      // drop from BOTH.
      const humans = members
        .map((id, i) => ({ id, user: users[i] }))
        .filter((entry): entry is { id: string; user: NonNullable<(typeof users)[number]> } =>
          Boolean(entry.user && !entry.user.isBot),
        );
      return {
        type: 'group_dm',
        name: null,
        participantNames: humans.map(({ user }) => user.userName || user.fullName),
        participantIds: humans.map(({ id }) => id),
      };
    } catch {
      return { type: 'group_dm', name: null };
    }
  } catch {
    return null;
  }
}

/**
 * The bot guard's DM author check: whether a Slack user is a bot, from the
 * adapter's cached users.info. Null when the lookup finds no one, so the
 * guard keeps the bot rule and the message stays dropped.
 */
export async function slackAuthorIsBot(slackAdapter: SlackAdapter, userId: string): Promise<boolean | null> {
  const user = await slackAdapter.getUser(userId);
  return user?.isBot ?? null;
}

/**
 * Card text reaches Block Kit as raw mrkdwn, where `&`, `<` and `>` are control
 * characters (links, mentions). Entity-escape them so untrusted values in
 * approval cards show as typed; a word joiner after `@` keeps a bare
 * @here/@channel/@everyone from becoming a mention.
 */
export function escapeSlackMrkdwn(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@(here|channel|everyone)\b/gi, '@\u2060$1');
}

/** Escape only the notification title; the Block Kit plain-text header stays exact. */
export function escapeSlackTitle(title: string): string {
  return title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function escapeCardTitles(adapter: Pick<SlackAdapter, 'webClient'>): void {
  // The SDK posts cards through its transport client; webClient is a separate
  // token-scoped client in newer releases. Older releases use webClient itself.
  const transport = adapter as unknown as { _client?: SlackAdapter['webClient'] };
  const chat = (transport._client ?? adapter.webClient)?.chat;
  if (!chat) return;
  const safeNotification = <T extends object>(args: T): T => {
    const payload = args as { text?: unknown; blocks?: unknown };
    if (typeof payload.text !== 'string' || !Array.isArray(payload.blocks)) return args;
    const header = payload.blocks.find((block) => block.type === 'header' && block.text?.type === 'plain_text');
    const title = header?.text?.text;
    return typeof title === 'string' && title
      ? { ...args, text: payload.text.replace(title, () => escapeSlackTitle(title)) }
      : args;
  };
  const post = chat.postMessage.bind(chat);
  chat.postMessage = (args) => post(safeNotification(args));
  const update = chat.update.bind(chat);
  chat.update = (args) => update(safeNotification(args));
}

/** Slack's answer for an app without the assistant scope (a plain, non-agent-view app). */
function isMissingAssistantScope(err: unknown): boolean {
  const data = (err as { data?: { error?: string; needed?: string } } | null)?.data;
  return data?.error === 'missing_scope' && (data.needed ?? '').split(',').includes('assistant:write');
}

/**
 * Agent-DM decoration: pinned suggested prompts and per-thread titles. Ids go
 * through the SDK's own codec (`slack:<channel>[:<ts>]`), as delivery does.
 * Slack errors reject so callers can log or retry (titles fail until the
 * assistant thread exists).
 */
export function slackAgentDmDecorations(
  slackAdapter: Pick<SlackAdapter, 'decodeThreadId' | 'setSuggestedPrompts' | 'setAssistantTitle'>,
  instance = 'slack',
): Required<Pick<ChannelAdapter, 'setSuggestedPrompts' | 'setThreadTitle'>> {
  // Nothing records whether an app was provisioned with agent_view, so the
  // bot's first missing_scope answer decides: decoration is then off for
  // this bot, with one info line instead of a warn per welcome and thread.
  let assistantScope = true;
  const assistantCall = async (call: () => Promise<void>): Promise<void> => {
    if (!assistantScope) return;
    try {
      await call();
    } catch (err) {
      if (!isMissingAssistantScope(err)) throw err;
      if (!assistantScope) return;
      assistantScope = false;
      log.info('Slack app has no assistant:write; agent DM prompts and thread titles are off', { instance });
    }
  };
  return {
    async setSuggestedPrompts(platformId, prompts, title) {
      const { channel } = slackAdapter.decodeThreadId(platformId);
      // No thread_ts: under agent_view the prompts pin to the top of the DM.
      await assistantCall(() => slackAdapter.setSuggestedPrompts(channel, undefined, prompts, title));
    },
    async setThreadTitle(_platformId, threadId, title) {
      const { channel, threadTs } = slackAdapter.decodeThreadId(threadId);
      // A DM-level id (the welcome session's) has no thread to title; skip it
      // like the SDK's startTyping does, instead of a warn on every install.
      if (!threadTs) return;
      await assistantCall(() => slackAdapter.setAssistantTitle(channel, threadTs, title));
    },
  };
}

/**
 * Report a user opening the bot's Messages tab as the bridge's DM-opened event.
 * Under agent_view Slack sends `app_home_opened` for this instead of
 * `assistant_thread_started`, and the SDK adapter drops it for the Messages tab
 * unless `agentView` is on. That option also changes DM thread ids, typing
 * status and session titles, and nothing records which apps have agent_view, so
 * it stays off and the event is translated here.
 */
export function forwardAgentDmOpened(slackAdapter: SlackAdapter): void {
  // Both members are protected in the SDK class.
  const inner = slackAdapter as unknown as {
    chat: Pick<ChatInstance, 'processAssistantThreadStarted'> | null;
    processEventPayload(payload: SlackEventPayload, options?: WebhookOptions): void;
  };
  const processEventPayload = inner.processEventPayload.bind(slackAdapter);
  inner.processEventPayload = (payload, options) => {
    processEventPayload(payload, options);
    const event = payload.event;
    if (event?.type !== 'app_home_opened' || event.tab !== 'messages' || !event.channel || !event.user) return;
    inner.chat?.processAssistantThreadStarted(
      {
        adapter: slackAdapter,
        channelId: event.channel,
        context: {},
        threadId: slackAdapter.encodeThreadId({ channel: event.channel, threadTs: '' }),
        threadTs: '',
        userId: event.user,
      },
      options,
    );
  };
}

/** The fields of a Slack Events API payload that forwardAgentDmOpened reads. */
interface SlackEventPayload {
  event?: { type: string; tab?: string; channel?: string; user?: string };
}

/** Construction knobs for one Slack bot identity. */
export interface SlackBridgeOptions {
  /**
   * Uppercased/underscored instance suffix appended to each token env key
   * after an underscore — 'ALPHA' reads SLACK_BOT_TOKEN_ALPHA /
   * SLACK_SIGNING_SECRET_ALPHA / SLACK_APP_TOKEN_ALPHA. Omit (or pass '')
   * for the default app's unsuffixed keys.
   */
  envKeySuffix?: string;
  /**
   * Registry/bridge instance key (e.g. 'slack-alpha'). Omit for the default
   * instance, keyed by channelType. channelType stays 'slack' either way —
   * instance is a host-side routing key only, so user ids, formatting,
   * container config, and the wiring-defaults declaration are shared with
   * the default Slack app.
   */
  instanceKey?: string;
}

const SLACK_THREAD_GONE = new Set(['thread_not_found', 'message_not_found', 'invalid_thread_ts']);

/**
 * Whether a Slack send failed because the thread it replied in is gone: the exact
 * Web API error code (`data.error`, a bare `code`, or the Web API's own message),
 * through any wrapping error. The outermost Slack code found decides, so
 * channel_not_found, is_archived, ratelimited or a network error is never a gone thread.
 */
export function isSlackThreadNotFound(err: unknown): boolean {
  for (let e = err, depth = 0; e && typeof e === 'object' && depth < 5; depth++) {
    const { data, code, message, cause, originalError } = e as {
      data?: { error?: unknown };
      code?: unknown;
      message?: unknown;
      cause?: unknown;
      originalError?: unknown;
    };
    if (typeof data?.error === 'string') return SLACK_THREAD_GONE.has(data.error);
    // Slack's codes are lower snake case; a wrapper's (NETWORK_ERROR) or Node's (ECONNRESET) is not, so look inside.
    if (typeof code === 'string' && /^[a-z][a-z0-9_]*$/.test(code)) return SLACK_THREAD_GONE.has(code);
    const said = typeof message === 'string' ? /^An API error occurred: (\w+)$/.exec(message)?.[1] : undefined;
    if (said) return SLACK_THREAD_GONE.has(said);
    e = cause ?? originalError;
  }
  return false;
}

/**
 * Build one Slack bot identity's bridge from its token set. The default app
 * is the zero-suffix call (used by the registration below); named instances
 * pass a suffix + instance key and get the exact same construction — Socket
 * Mode opt-in, channel-name resolution, SLACK_DEFAULTS declaration. Returns
 * null when the bot token is missing so the registry surfaces its normal
 * "credentials missing, skipping" warning.
 */
export function createSlackBridge(options: SlackBridgeOptions = {}): ChannelAdapter | null {
  const suffix = options.envKeySuffix ? `_${options.envKeySuffix}` : '';
  const keys = {
    botToken: `SLACK_BOT_TOKEN${suffix}`,
    signingSecret: `SLACK_SIGNING_SECRET${suffix}`,
    appToken: `SLACK_APP_TOKEN${suffix}`,
  };
  const env = readEnvFile([keys.botToken, keys.signingSecret, keys.appToken]);
  const botToken = env[keys.botToken];
  if (!botToken) return null;
  // An xapp-… token enables Socket Mode: events arrive over an outbound
  // WebSocket, so no public HTTPS endpoint is required. When set, the
  // signing secret is optional (Slack signs socket frames separately).
  const appToken = env[keys.appToken];
  const slackAdapter = createSlackAdapter({
    botToken,
    signingSecret: env[keys.signingSecret],
    appToken,
    mode: appToken ? 'socket' : 'webhook',
  });
  setSlackAuthorIsBotResolver(options.instanceKey ?? 'slack', (userId) => slackAuthorIsBot(slackAdapter, userId));
  escapeCardTitles(slackAdapter);
  forwardAgentDmOpened(slackAdapter);
  const bridge = createChatSdkBridge({
    adapter: slackAdapter,
    extractRawText: slackRawTextExtractor(slackAdapter),
    // Spread, so an older core without this option still type-checks (and ignores it).
    ...{ escapeCardText: escapeSlackMrkdwn },
    instance: options.instanceKey, // undefined ⇒ default instance (keyed by channelType)
    concurrency: 'concurrent',
    supportsThreads: true,
    maxTextLength: SLACK_MAX_TEXT_LENGTH,
    defaults: SLACK_DEFAULTS,
    // Spread, so an older core without this option still type-checks (and ignores it).
    ...{ isThreadNotFoundError: isSlackThreadNotFound },
  });
  bridge.resolveChannelName = async (platformId: string) => {
    try {
      const info = await slackAdapter.fetchThread(platformId);
      return (info as { channelName?: string }).channelName ?? null;
    } catch {
      return null;
    }
  };
  // Conversation classification closes over THIS identity's adapter, so
  // every instance (default or named) resolves through its own token.
  // ChannelAdapter does not declare resolveConversation yet — the extension
  // rides on the returned object until the core seam lands.
  return Object.assign(bridge, {
    resolveConversation: (platformId: string) => resolveSlackConversation(slackAdapter, platformId),
    ...slackAgentDmDecorations(slackAdapter, options.instanceKey),
  });
}

/** Env-key suffix for a named instance: uppercased, dashes → underscores. */
export function instanceEnvKeySuffix(name: string): string {
  return name.toUpperCase().replace(/-/g, '_');
}

/**
 * Build one named instance's bridge from its per-instance token set, through
 * the shared factory. Returns null when the bot token is missing so the
 * registry surfaces its normal "credentials missing, skipping" warning.
 *
 * Exported so a test can drive the real factory against a token set.
 */
export function slackInstanceBridgeFactory(name: string): ChannelAdapter | null {
  return createSlackBridge({
    envKeySuffix: instanceEnvKeySuffix(name),
    instanceKey: `slack-${name}`,
  });
}

registerChannelAdapter('slack', {
  factory: () => createSlackBridge(),
  defaults: SLACK_DEFAULTS,
});

// Named instances — registration is unconditional for every listed name so a
// missing token set surfaces as the registry's "credentials missing, skipping"
// warning at boot rather than a silently absent bot. Every registration carries
// the same SLACK_DEFAULTS declaration as the default app, so offline creation
// paths (setup, ncl) resolve declared wiring defaults for named instances too.
for (const raw of (readEnvFile(['SLACK_INSTANCES']).SLACK_INSTANCES ?? '').split(',')) {
  const name = raw.trim();
  if (!name) continue;
  registerChannelAdapter(`slack-${name}`, {
    factory: () => slackInstanceBridgeFactory(name),
    defaults: SLACK_DEFAULTS,
  });
}
