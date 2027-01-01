/**
 * Inbound message routing.
 *
 * Channel adapter event → resolve messaging group → sender resolver →
 * resolve/pick agent → access gate → resolve/create session → write
 * messages_in → wake container.
 *
 * Two module hooks (registered by the permissions module):
 *   - `setSenderResolver` runs BEFORE agent resolution so user rows get
 *     upserted even if the message ends up dropped by agent wiring.
 *     Without the module, userId is null and downstream code tolerates it.
 *   - `setAccessGate` runs AFTER agent resolution so policy decisions can
 *     branch on the target agent group. Without the module, access is
 *     allow-all.
 *
 * `dropped_messages` is core audit infra. Core writes rows for structural
 * drops (no agent wired, no trigger match); the access gate writes rows
 * for policy refusals.
 */
import { getChannelAdapter, getChannelDefaults } from './channels/channel-registry.js';
import { resolveThreadPolicy, resolveUnknownSenderPolicy } from './channels/channel-defaults.js';
import { gateCommand } from './command-gate.js';
import { getDeliveryAdapter } from './delivery.js';
import { getAgentGroup } from './db/agent-groups.js';
import { recordDroppedMessage } from './db/dropped-messages.js';
import {
  createMessagingGroupIfAbsent,
  getMessagingGroupAgents,
  getMessagingGroupWithAgentCount,
} from './db/messaging-groups.js';
import { findSessionForAgent } from './db/sessions.js';
import { backfillSession, fanInboundMessage } from './modules/cross-session-context/index.js';
import { recordConversationRoot, recordExistingSessionRoot } from './modules/cross-session-context/timeline.js';
import { gatherWakeContext, takeWriteTurn } from './wake-context.js';
import { startTypingRefresh, stopTypingRefresh } from './modules/typing/index.js';
import { log } from './log.js';
import { resolveSession, withExistingMailboxSession, writeSessionMessage } from './session-manager.js';
import { requestWake } from './request-wake.js';
import { getSession } from './db/sessions.js';
import { commandText, slashCommandName } from './slash-command.js';
import type { AgentGroup, MessagingGroup, MessagingGroupAgent, Session } from './types.js';
import type { WakeEvidence } from './mailbox/types.js';
import type { InboundEvent } from './channels/adapter.js';

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Sender-resolver hook. Runs before agent resolution.
 *
 * The permissions module registers this to extract the sender's namespaced
 * user id and upsert the users row. Returns null when the payload doesn't
 * carry enough info to identify a sender. Without the hook, every message
 * arrives at the gate with userId=null.
 */
export type SenderResolverFn = (event: InboundEvent) => string | null | Promise<string | null>;

let senderResolver: SenderResolverFn | null = null;

export function setSenderResolver(fn: SenderResolverFn): void {
  if (senderResolver) {
    log.warn('Sender resolver overwritten');
  }
  senderResolver = fn;
}

/**
 * Access-gate hook. Runs after agent resolution.
 *
 * The permissions module registers this; without it, core defaults to
 * allow-all. The gate receives the raw event so it can extract the sender
 * name for audit-trail purposes, and it is responsible for recording its
 * own `dropped_messages` row on refusal (structural drops are already
 * recorded by core before the gate runs).
 */
export type AccessGateResult = { allowed: true } | { allowed: false; reason: string };

export type AccessGateFn = (
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agentGroupId: string,
) => AccessGateResult | Promise<AccessGateResult>;

let accessGate: AccessGateFn | null = null;

export function setAccessGate(fn: AccessGateFn): void {
  if (accessGate) {
    log.warn('Access gate overwritten');
  }
  accessGate = fn;
}

/**
 * Per-wiring sender-scope hook. Runs alongside the access gate for each
 * agent that would otherwise engage — lets the permissions module enforce
 * `sender_scope='known'` on wirings that are stricter than the messaging
 * group's `unknown_sender_policy`. When the hook isn't registered (module
 * not installed), sender_scope is a no-op.
 */
export type SenderScopeGateFn = (
  event: InboundEvent,
  userId: string | null,
  mg: MessagingGroup,
  agent: MessagingGroupAgent,
) => AccessGateResult | Promise<AccessGateResult>;

let senderScopeGate: SenderScopeGateFn | null = null;

export function setSenderScopeGate(fn: SenderScopeGateFn): void {
  if (senderScopeGate) {
    log.warn('Sender-scope gate overwritten');
  }
  senderScopeGate = fn;
}

/**
 * Per-wiring engagement-gate hook. For each wired agent, core decides whether
 * an inbound message will 'wake' the agent, 'accumulate' (stored as context),
 * or 'drop'. Registered gates then run in registration order before the
 * message is delivered to that wiring's session mailbox (when core engagement
 * fires and the access or sender-scope gate refuses, those gates have already
 * run and may have recorded a drop or sender-approval prompt).
 *
 * A gate can only narrow the outcome ('wake' -> 'accumulate' -> 'drop'), so it
 * can never admit a sender refused by the access or sender-scope gate. A gate
 * returning 'accumulate' on a wiring whose ignored_message_policy is 'drop'
 * clamps immediately to 'drop' so subsequent gates see the effective outcome.
 * Gates are invoked even when the outcome is already 'drop' so rate or loop
 * limiters can observe unaddressed traffic — note that core only runs access
 * and sender-scope gates when engagement fires, so 'drop' and 'accumulate' do
 * not imply an admitted sender.
 *
 * Gates receive shallow-isolated snapshots of event, mg, and wiring so
 * mutations inside a gate cannot alter routing or subsequent wirings. A throw
 * or invalid return value logs an error and fails closed to 'drop' for that
 * wiring (later gates for the same wiring see 'drop' and cannot widen it)
 * without aborting delivery to other wired agents. Returns an idempotent
 * unregister function.
 */
export type EngagementOutcome = 'wake' | 'accumulate' | 'drop';

export interface EngagementGateInput {
  event: Readonly<InboundEvent>;
  userId: string | null;
  mg: Readonly<MessagingGroup>;
  wiring: Readonly<MessagingGroupAgent>;
  /** Thread id after the wiring's thread policy (null = no thread). */
  threadId: string | null;
  outcome: EngagementOutcome;
}

export type EngagementGateFn = (input: EngagementGateInput) => EngagementOutcome | Promise<EngagementOutcome>;

const OUTCOME_RANK: Record<EngagementOutcome, number> = { drop: 0, accumulate: 1, wake: 2 };

interface EngagementGateEntry {
  gate: EngagementGateFn;
}

const engagementGates = new Set<EngagementGateEntry>();

export function registerEngagementGate(fn: EngagementGateFn): () => void {
  const entry: EngagementGateEntry = { gate: fn };
  engagementGates.add(entry);
  return () => {
    engagementGates.delete(entry);
  };
}

async function applyEngagementGates(input: EngagementGateInput): Promise<EngagementOutcome> {
  const clamp = (value: EngagementOutcome): EngagementOutcome =>
    value === 'accumulate' && input.wiring.ignored_message_policy !== 'accumulate' ? 'drop' : value;
  let outcome = clamp(input.outcome);
  if (engagementGates.size === 0) return outcome;
  const snapshot = [...engagementGates];
  for (const { gate } of snapshot) {
    const gateEvent: InboundEvent = {
      ...input.event,
      message: { ...input.event.message },
      ...(input.event.replyTo ? { replyTo: { ...input.event.replyTo } } : {}),
    };
    let asked: unknown;
    try {
      asked = await gate({
        event: gateEvent,
        userId: input.userId,
        mg: { ...input.mg },
        wiring: { ...input.wiring },
        threadId: input.threadId,
        outcome,
      });
    } catch (err) {
      log.error('Engagement gate threw; failing closed to drop for wiring', {
        messagingGroupId: input.mg.id,
        agentGroupId: input.wiring.agent_group_id,
        err,
      });
      outcome = 'drop';
      continue;
    }
    if (typeof asked !== 'string' || !Object.hasOwn(OUTCOME_RANK, asked)) {
      log.error('Engagement gate returned invalid outcome; failing closed to drop for wiring', {
        messagingGroupId: input.mg.id,
        agentGroupId: input.wiring.agent_group_id,
        returned: asked,
      });
      outcome = 'drop';
      continue;
    }
    const candidate = asked as EngagementOutcome;
    if (OUTCOME_RANK[candidate] < OUTCOME_RANK[outcome]) outcome = clamp(candidate);
  }
  return outcome;
}

/**
 * Message-interceptor hook. Runs at the very top of routeInbound, before
 * messaging-group resolution. When an interceptor returns true the message is
 * consumed and routing stops. Multiple interceptors may register; they run in
 * registration order and the first to claim the message (return true) wins.
 *
 * Used by modules to capture free-text DM replies during multi-step approval
 * flows — the permissions module (agent naming during channel registration)
 * and the approvals module (reject-with-reason capture).
 */
export type MessageInterceptorFn = (event: InboundEvent) => Promise<boolean>;

const messageInterceptors: MessageInterceptorFn[] = [];

export function registerMessageInterceptor(fn: MessageInterceptorFn): void {
  messageInterceptors.push(fn);
}

/**
 * Channel-registration hook. Runs when the router sees a mention/DM on a
 * messaging group that has no wirings AND hasn't been denied. The hook is
 * expected to escalate to an owner (card, etc.) and arrange for future
 * replay via routeInbound after approval. Fire-and-forget from the
 * router's perspective.
 *
 * Registered by the permissions module. Without the module the router
 * silently records the drop with reason='no_agent_wired' and moves on.
 */
export type ChannelRequestGateFn = (mg: MessagingGroup, event: InboundEvent) => Promise<void>;

let channelRequestGate: ChannelRequestGateFn | null = null;

export function setChannelRequestGate(fn: ChannelRequestGateFn): void {
  if (channelRequestGate) {
    log.warn('Channel-request gate overwritten');
  }
  channelRequestGate = fn;
}

/**
 * Session-created hook. When an engaged (waking) message creates a
 * brand-new session, registered hooks are notified after the triggering
 * message is written to the session's inbound DB, with the resolved
 * messaging group, thread id, session mode, and triggering message.
 *
 * Channel modules can use it for platform-specific conversation bootstrap
 * (thread naming, retiring onboarding affordances) without the router
 * carrying platform timing knowledge. The hook fires for every
 * created+engaged session — is_group / session-mode filtering is the
 * consumer's business.
 *
 * Fire-and-forget: hooks are try/caught (and async rejections logged), so
 * a failing hook can never affect routing or the container wake. No-op
 * when nothing is registered.
 */
export interface SessionCreatedEvent {
  /** The just-created session. */
  session: Session;
  /** The messaging group the triggering message arrived on. */
  mg: MessagingGroup;
  /** Platform address of the triggering inbound event. */
  platformId: string;
  /** Resolved thread id after the wiring's thread policy (null = no thread). */
  threadId: string | null;
  /** Resolved session mode after the wiring's thread policy. */
  sessionMode: MessagingGroupAgent['session_mode'];
  /** The triggering inbound message as received from the adapter. */
  message: { id: string; kind: string; content: string; timestamp: string };
}

export type SessionCreatedHook = (event: SessionCreatedEvent) => void | Promise<void>;

const sessionCreatedHooks: SessionCreatedHook[] = [];

export function registerSessionCreatedHook(hook: SessionCreatedHook): void {
  sessionCreatedHooks.push(hook);
}

function dispatchSessionCreated(event: SessionCreatedEvent): void {
  for (const hook of sessionCreatedHooks) {
    try {
      Promise.resolve(hook(event)).catch((err) =>
        log.error('Session-created hook failed', { sessionId: event.session.id, err }),
      );
    } catch (err) {
      log.error('Session-created hook threw', { sessionId: event.session.id, err });
    }
  }
}

function safeParseContent(raw: string): { text?: string; sender?: string; senderId?: string } {
  try {
    return JSON.parse(raw);
  } catch {
    return { text: raw };
  }
}

/**
 * Route an inbound message from a channel adapter to the correct session.
 * Creates messaging group + session if they don't exist yet.
 */
export async function routeInbound(event: InboundEvent): Promise<void> {
  // Pre-route interceptors — let modules consume messages before any routing
  // (e.g. free-text DM replies during multi-step approval flows). They run in
  // registration order; the first to claim the message stops routing. The
  // sequential await is intentional — first-to-claim is order-dependent.
  for (const intercept of messageInterceptors) {
    if (await intercept(event)) return;
  }

  // 0. Apply the adapter's thread policy. Non-threaded adapters (Telegram,
  //    WhatsApp, iMessage, email) collapse threads to the channel. Resolved
  //    by the RECEIVING instance — sibling instances of one platform can
  //    differ in thread support.
  const adapter = getChannelAdapter(event.instance ?? event.channelType);
  if (adapter && !adapter.supportsThreads) {
    event = { ...event, threadId: null };
  }

  const isMention = event.message.isMention === true;

  // 1. Combined lookup: messaging_group row + count of wired agents in a
  //    single query. Cheap short-circuit for the common "unwired channel"
  //    case — one DB read and we're out, no auto-create, no sender
  //    resolution, no log spam. Exact-on-instance: an unknown named
  //    instance falls through to auto-create rather than hijacking a
  //    sibling instance's row.
  const found = await getMessagingGroupWithAgentCount(
    event.channelType,
    event.platformId,
    event.instance ?? event.channelType,
  );

  let mg: MessagingGroup;
  let agentCount: number;
  if (!found) {
    // No messaging_groups row. Auto-create only when the message warrants
    // attention (the bot was addressed — @mention or DM). Plain chatter in
    // channels we merely sit in stays silent — no row, no DB writes.
    if (!isMention) return;
    const mgId = `mg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    mg = {
      id: mgId,
      channel_type: event.channelType,
      platform_id: event.platformId,
      // Persist the receiving instance — without this, the first bot's row
      // would absorb every sibling instance's traffic.
      instance: event.instance ?? event.channelType,
      name: null,
      is_group: event.message.isGroup ? 1 : 0,
      // Policy from the receiving channel's declared defaults (DM vs group
      // context); undeclared adapters resolve through the behavior-faithful
      // fallback, which is 'request_approval' in both contexts — identical
      // to the historical hardcode.
      unknown_sender_policy: resolveUnknownSenderPolicy(
        event.instance ?? event.channelType,
        event.message.isGroup === true,
        event.channelType,
      ),
      denied_at: null,
      created_at: new Date().toISOString(),
    };
    const created = await createMessagingGroupIfAbsent(mg);
    const resolved = await getMessagingGroupWithAgentCount(
      event.channelType,
      event.platformId,
      event.instance ?? event.channelType,
    );
    if (!resolved) throw new Error('Messaging group disappeared after first-message insert');
    mg = resolved.mg;
    agentCount = resolved.agentCount;
    if (created) {
      log.info('Auto-created messaging group', {
        id: mgId,
        channelType: event.channelType,
        platformId: event.platformId,
      });
    }
  } else {
    mg = found.mg;
    agentCount = found.agentCount;
  }

  // 1b. No wirings — either silent drop (plain chatter / denied channel) or
  //     escalate to owner for channel-registration approval.
  if (agentCount === 0) {
    if (!isMention) return;
    if (mg.denied_at) {
      log.debug('Message dropped — channel was denied by owner', {
        messagingGroupId: mg.id,
        deniedAt: mg.denied_at,
      });
      return;
    }

    const parsed = safeParseContent(event.message.content);
    await recordDroppedMessage({
      channel_type: event.channelType,
      platform_id: event.platformId,
      user_id: null,
      sender_name: parsed.sender ?? null,
      reason: 'no_agent_wired',
      messaging_group_id: mg.id,
      agent_group_id: null,
    });

    if (channelRequestGate) {
      // Fire-and-forget escalation. The gate is expected to build a card,
      // persist pending_channel_approvals, and replay the event via
      // routeInbound after approval. Errors are logged internally — the
      // user's message still stays dropped here either way.
      void channelRequestGate(mg, event).catch((err) =>
        log.error('Channel-request gate threw', { messagingGroupId: mg.id, err }),
      );
    } else {
      log.warn('MESSAGE DROPPED — no agent groups wired and no channel-request gate registered', {
        messagingGroupId: mg.id,
        channelType: event.channelType,
        platformId: event.platformId,
      });
    }
    return;
  }

  // 2. Sender resolution (permissions module upserts the users row as a
  //    side effect so later role/access lookups find a real record).
  //    Without the module, userId is null — downstream tolerates it.
  const userId: string | null = senderResolver ? await senderResolver(event) : null;

  // 3. Fetch wired agents in full (we already know the count is > 0; now
  //    we need their actual rows for fan-out).
  const agents = await getMessagingGroupAgents(mg.id);

  // 4. Fan-out: evaluate each wired agent independently against engage_mode,
  //    sender_scope, and access gate. An agent that engages gets its own
  //    session and container wake. An agent that declines but has
  //    ignored_message_policy='accumulate' still gets the message stored in
  //    its session without triggering a wake so the context is available when it does
  //    engage later. Drop policy = skip silently.
  //
  //    Subscribe (for mention-sticky wirings on threaded platforms) fires
  //    once per message from this loop — the first engaging mention-sticky
  //    wiring triggers adapter.subscribe(...); subsequent wirings don't
  //    re-subscribe (chat.subscribe is idempotent anyway, but the flag
  //    avoids the extra await).
  const parsed = safeParseContent(event.message.content);
  const messageText = parsed.text ?? '';

  // Per-wiring thread policy inputs, resolved once per event. Each wiring's
  // threads override (NULL = inherit) resolves against the channel's declared
  // defaults, hard-bounded by the live adapter's raw capability. Undeclared
  // adapters resolve through the behavior-faithful fallback, so a NULL-threads
  // wiring reproduces the historical supportsThreads-derived routing exactly.
  const channelDefaults = getChannelDefaults(mg.instance ?? mg.channel_type, mg.channel_type);
  const supportsThreads = adapter?.supportsThreads === true;

  let engagedCount = 0;
  let accumulatedCount = 0;
  let subscribed = false;

  for (const agent of agents) {
    const agentGroup = await getAgentGroup(agent.agent_group_id);
    if (!agentGroup) continue;

    // Effective thread id for THIS wiring: the event-derived address is
    // policy-stripped when the wiring (or its channel declaration) opts out
    // of threads. event.replyTo is operator intent from the CLI admin
    // transport and is never nulled. Guard: platform thread ids must never
    // collide with the reserved 'system:%' session namespace
    // (src/db/sessions.ts) — they are platform-native identifiers, and this
    // is the only place an inbound thread id enters session resolution.
    const threadsEnabled = resolveThreadPolicy(
      agent.threads ?? null,
      channelDefaults,
      mg.is_group === 1,
      supportsThreads,
    );
    const effectiveThreadId = threadsEnabled ? event.threadId : null;

    const engages = await evaluateEngage(agent, messageText, isMention, mg, effectiveThreadId);

    const accessOk = engages && (!accessGate || (await accessGate(event, userId, mg, agent.agent_group_id)).allowed);
    const scopeOk = engages && (!senderScopeGate || (await senderScopeGate(event, userId, mg, agent)).allowed);

    // Accumulate stores the message as silent context. We allow it when
    // engagement simply didn't fire, but NOT when engagement fired and
    // the access/scope gate refused — those refusals are security
    // decisions about an untrusted sender, and silently storing their
    // message (which also stages their attachments to disk via
    // writeSessionMessage → extractAttachmentFiles) is exactly what the
    // gate is meant to prevent.
    const accumulates = !engages && agent.ignored_message_policy === 'accumulate';
    const outcome = await applyEngagementGates({
      event,
      userId,
      mg,
      wiring: agent,
      threadId: effectiveThreadId,
      outcome: engages && accessOk && scopeOk ? 'wake' : accumulates ? 'accumulate' : 'drop',
    });

    if (outcome === 'wake') {
      await deliverToAgent(agent, agentGroup, mg, event, userId, threadsEnabled, effectiveThreadId, true);
      engagedCount++;

      // Mention-sticky: ask the adapter to subscribe the thread so the
      // platform's subscribed-message path carries follow-ups without
      // requiring another @mention. Uses this wiring's OWN effective thread
      // id — a non-null value already implies the adapter supports threads
      // (resolveThreadPolicy hard-ANDs the capability). DMs, non-threaded
      // platforms, and thread-opted-out wirings skip.
      if (
        !subscribed &&
        agent.engage_mode === 'mention-sticky' &&
        adapter?.subscribe &&
        effectiveThreadId !== null &&
        mg.is_group !== 0
      ) {
        subscribed = true;
        // Fire-and-forget — subscribe is platform-side bookkeeping and
        // shouldn't block message routing. Errors are logged inside the
        // adapter (or by the promise rejection handler below).
        void adapter.subscribe(event.platformId, effectiveThreadId).catch((err) => {
          log.warn('adapter.subscribe failed', { channelType: event.channelType, threadId: effectiveThreadId, err });
        });
      }
    } else if (outcome === 'accumulate') {
      await deliverToAgent(agent, agentGroup, mg, event, userId, threadsEnabled, effectiveThreadId, false);
      accumulatedCount++;
    } else {
      log.debug('Message not engaged for agent (drop policy)', {
        agentGroupId: agent.agent_group_id,
        engage_mode: agent.engage_mode,
        engages,
        accessOk,
        scopeOk,
      });
    }
  }

  if (engagedCount + accumulatedCount === 0) {
    await recordDroppedMessage({
      channel_type: event.channelType,
      platform_id: event.platformId,
      user_id: userId,
      sender_name: parsed.sender ?? null,
      reason: 'no_agent_engaged',
      messaging_group_id: mg.id,
      agent_group_id: null,
    });
  }
}

/**
 * Decide whether a given wired agent should engage on this message.
 *
 *   'pattern'        — regex test on text; '.' = always
 *   'mention'        — bot must be mentioned on the platform. Resolved by
 *                      the adapter (SDK-level) and forwarded as
 *                      `event.message.isMention`. Agent display name
 *                      (`agent_group.name`) is irrelevant — users address
 *                      the bot via its platform username (@botname on
 *                      Telegram, user-id mention on Slack/Discord), not
 *                      via the agent's NanoClaw-side display name. If a
 *                      user wants to disambiguate between multiple agents
 *                      wired to one chat, use engage_mode='pattern' with
 *                      the disambiguator as the regex.
 *   'mention-sticky' — platform mention OR this agent was already woken
 *                      in an active per-thread session for (agent, mg,
 *                      thread). A session that holds only accumulated
 *                      chatter does not count.
 */
async function evaluateEngage(
  agent: MessagingGroupAgent,
  text: string,
  isMention: boolean,
  mg: MessagingGroup,
  threadId: string | null,
): Promise<boolean> {
  switch (agent.engage_mode) {
    case 'pattern': {
      const pat = agent.engage_pattern ?? '.';
      if (pat === '.') return true;
      try {
        return new RegExp(pat).test(text);
      } catch {
        // Bad regex: fail open so admin sees the agent responding + can fix.
        return true;
      }
    }
    case 'mention':
      return isMention;
    case 'mention-sticky': {
      if (isMention) return true;
      if (mg.is_group === 0) return false; // DMs never use mention-sticky sensibly
      const existing = await findSessionForAgent(agent.agent_group_id, mg.id, threadId);
      if (!existing) return false;
      // An inbox with no evidence (e.g. after a folder reset) keeps the thread active.
      return (await inboxWakeEvidence(agent.agent_group_id, existing.id)) !== 'chatter';
    }
    default:
      // Unrecognized engage_mode (e.g. stale data from a past CLI version,
      // or a direct DB write — the column has no CHECK constraint). Fail
      // closed but leave a trail so this doesn't look like a mystery drop.
      log.warn('Unknown engage_mode — treating as no-engage. Check wiring configuration.', {
        engage_mode: agent.engage_mode,
        wiring_id: agent.id,
      });
      return false;
  }
}

/**
 * What a session's inbox shows: 'woken' once anything woke the agent there,
 * 'chatter' when it holds only silent context (ignored_message_policy=
 * 'accumulate'), 'none' when missing, empty or unreadable.
 */
async function inboxWakeEvidence(agentGroupId: string, sessionId: string): Promise<WakeEvidence> {
  try {
    return (await withExistingMailboxSession(agentGroupId, sessionId, (mailbox) => mailbox.wakeEvidence())) ?? 'none';
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unreadable inbox must not drop the message
  } catch (err) {
    log.warn('mention-sticky: could not read session inbox, treating thread as active', { sessionId, err });
    return 'none';
  }
}

async function deliverToAgent(
  agent: MessagingGroupAgent,
  agentGroup: AgentGroup,
  mg: MessagingGroup,
  event: InboundEvent,
  userId: string | null,
  threadsEnabled: boolean,
  effectiveThreadId: string | null,
  wake: boolean,
): Promise<void> {
  // Apply the resolved thread policy (wiring override AND channel declaration
  // AND adapter capability — resolveThreadPolicy at fanout): thread-enabled
  // wiring in a group chat → per-thread session regardless of wiring
  // session_mode. agent-shared preserved (it's a cross-channel directive the
  // adapter doesn't know about). DMs collapse sub-threads to one session
  // (is_group=0 short-circuit).
  let effectiveSessionMode = agent.session_mode;
  if (threadsEnabled && effectiveSessionMode !== 'agent-shared' && mg.is_group !== 0) {
    effectiveSessionMode = 'per-thread';
  }

  // The inbound row's (channel_type, platform_id, thread_id) is the address
  // the agent's reply will be delivered to. Normally it mirrors the source
  // (stamped from the event, with the wiring's thread policy applied). When
  // the caller supplied `replyTo` (CLI admin transport acting on operator
  // intent), the reply is redirected there — replyTo is exempt from
  // thread-policy stripping.
  const deliveryAddr = event.replyTo ?? {
    channelType: event.channelType,
    platformId: event.platformId,
    threadId: effectiveThreadId,
  };

  // Command gate: classify slash commands before they reach the container.
  // Filtered commands are dropped silently. Denied admin commands get a
  // permission-denied reply sent straight to the chat: outbound.db belongs to
  // the container, and a host write there can collide with its writes. It runs
  // before resolveSession: a filtered or denied command creates no session,
  // which mention-sticky would read as an active thread.
  if (event.message.kind === 'chat' || event.message.kind === 'chat-sdk') {
    const gate = await gateCommand(event.message.content, userId, agent.agent_group_id);
    if (gate.action === 'filter') {
      log.debug('Filtered command dropped by gate', { agentGroupId: agent.agent_group_id });
      return;
    }
    if (gate.action === 'deny') {
      // Nobody addressed the agent: a silently accumulated message gets no reply.
      if (!wake) return;
      log.info('Admin command denied by gate', { command: gate.command, userId, agentGroupId: agent.agent_group_id });
      const adapter = getDeliveryAdapter();
      if (!adapter) {
        log.warn('Permission-denied reply not sent: no delivery adapter', { command: gate.command });
        return;
      }
      try {
        await adapter.deliver(
          deliveryAddr.channelType,
          deliveryAddr.platformId,
          deliveryAddr.threadId,
          'chat',
          JSON.stringify({ text: `Permission denied: ${gate.command} requires admin access.` }),
          undefined,
          event.replyTo ? undefined : mg.instance,
        );
        // eslint-disable-next-line no-catch-all/no-catch-all -- a failed reply must not fail inbound routing
      } catch (err) {
        log.error('Failed to deliver permission-denied reply', { command: gate.command, err });
      }
      return;
    }
  }

  const { session, created } = await resolveSession(
    agent.agent_group_id,
    mg.id,
    effectiveThreadId,
    effectiveSessionMode,
  );

  const messageId = messageIdForAgent(event.message.id, agent.agent_group_id);
  // In arrival order: a message waiting for wake context is not overtaken. The
  // finally releases the turn on every way out, so no exit holds the next message.
  const turn = takeWriteTurn(session.id);
  let startedTyping = false;
  try {
    if (wake) {
      // Cross-session context backfill: a just-born or long-idle session is
      // seeded with its conversation's recent top-level timeline from the
      // conversation's hot set BEFORE the triggering message is written, so
      // replying to something said in another thread lands with that context
      // in view. Bounded (K sources, one read of the conversation timeline);
      // a hot session is a one-query no-op. Never throws.
      // The person sees the agent is on it before any context is gathered.
      // The wake below starts it again: a second typing call to the platform,
      // which also restarts the refresher's grace window.
      startedTyping = showTypingNow(session, event, effectiveThreadId, mg);
      await backfillSession(agentGroup, session, mg, { created });
      // The runner runs a command only when nothing comes before it.
      if (slashCommandName(commandText(event.message.content)) === null) {
        await gatherWakeContext({ agentGroup, session, mg, wiring: agent, created, trigger: event.message });
      }
    }

    await turn.previous;
    await writeSessionMessage(session.agent_group_id, session.id, {
      id: messageId,
      kind: event.message.kind,
      timestamp: event.message.timestamp,
      platformId: deliveryAddr.platformId,
      channelType: deliveryAddr.channelType,
      threadId: deliveryAddr.threadId,
      content: event.message.content,
      trigger: wake,
    });
  } catch (err) {
    // The agent never got the message, so an indicator this message started ends
    // here. One that was already running belongs to an earlier message.
    if (startedTyping) stopTypingRefresh(session.id);
    throw err;
  } finally {
    turn.release();
  }

  if (wake) {
    // A session's first waking message is its root in the conversation
    // timeline, which the next new thread's backfill reads (never throws). A
    // session made by a message that did not wake it gets its root here too.
    if (created) {
      void recordConversationRoot(session, {
        kind: event.message.kind,
        channelType: deliveryAddr.channelType,
        content: event.message.content,
        timestamp: event.message.timestamp,
      });
    } else {
      void recordExistingSessionRoot(session);
    }
  }

  if (wake && created) {
    // A brand-new engaged session: notify registered modules with the
    // resolved wiring context (fire-and-forget — see dispatchSessionCreated).
    dispatchSessionCreated({
      session,
      mg,
      platformId: event.platformId,
      threadId: effectiveThreadId,
      sessionMode: effectiveSessionMode,
      message: {
        id: event.message.id,
        kind: event.message.kind,
        content: event.message.content,
        timestamp: event.message.timestamp,
      },
    });
  }

  log.info('Message routed', {
    sessionId: session.id,
    agentGroup: agent.agent_group_id,
    engage_mode: agent.engage_mode,
    kind: event.message.kind,
    userId,
    wake,
    created,
    agentGroupName: agentGroup.name,
  });

  if (wake) {
    // Typing indicator + wake are only for the engaged branch; accumulated
    // messages sit silently until a real trigger fires.
    // Typing fires via the adapter instance that owns this chat's row.
    startTypingRefresh(
      session.id,
      session.agent_group_id,
      event.channelType,
      event.platformId,
      effectiveThreadId,
      mg.instance,
    );
    const freshSession = await getSession(session.id);
    if (freshSession) {
      const woke = await requestWake(freshSession, 'inbound-message');
      // requestWake never throws — it returns false on transient spawn
      // failure (host-sweep retries). Stop the typing indicator we just
      // started so it doesn't leak; the inbound row stays pending.
      if (!woke) stopTypingRefresh(freshSession.id);
    }

    // Cross-session context: fan the triggering message into the
    // conversation's recently active sibling sessions as trigger=0
    // 'session-echo' rows. Only the engaged branch fans — the accumulate
    // branch (trigger=0) never does, so ambient backlog is never copied
    // twice. Fired AFTER the wake and left unawaited: echoes are ambient
    // context for OTHER sessions and must never sit between a user's message
    // and its container. Bounded audience + concurrent writes; never throws.
    void fanInboundMessage({
      session,
      mg,
      messageId,
      kind: event.message.kind,
      channelType: deliveryAddr.channelType,
      content: event.message.content,
      timestamp: event.message.timestamp,
    });
  }
}

/**
 * When fanning out, the same inbound message lands in multiple per-agent
 * session DBs. messages_in.id is PRIMARY KEY, so reuse of the raw id would
 * collide across sessions (or, more subtly, within one session if re-routed
 * after a retry). Namespace by agent_group_id to keep ids unique per session.
 */
function messageIdForAgent(baseId: string | undefined, agentGroupId: string): string {
  const id = baseId && baseId.length > 0 ? baseId : generateId();
  return `${id}:${agentGroupId}`;
}

/** The typing indicator for a message about to be written, through the instance that owns its chat. */
function showTypingNow(s: Session, e: InboundEvent, threadId: string | null, mg: MessagingGroup): boolean {
  return startTypingRefresh(s.id, s.agent_group_id, e.channelType, e.platformId, threadId, mg.instance);
}
