import { findByName, getAllDestinations, type DestinationEntry } from './destinations.js';
import {
  getPendingMessages,
  markProcessing,
  markCompleted,
  markScriptSkipped,
  type MessageInRow,
} from './db/messages-in.js';
import { getUndeliveredMessages, writeMessageOut, type MessageOutRow } from './db/messages-out.js';
import { clearStaleProcessingAcks } from './db/container-state.js';
import { resolveDestinationThread } from './db/session-routing.js';
import { touchHeartbeat } from './heartbeat.js';
import { getAgentMailbox } from './mailbox/index.js';
import {
  clearContinuation,
  getContinuation,
  clearCurrentReplyRoute,
  migrateLegacyContinuation,
  setContinuation,
  setCurrentReplyRoute,
} from './db/session-state.js';
import {
  formatMessages,
  extractRouting,
  categorizeMessage,
  FAILURE_NOTICE_FIELD,
  GENERIC_FAILURE_NOTICE,
  isClearCommand,
  isFailureNotice,
  isRunnerCommand,
  isSessionEcho,
  stripInternalTags,
  type RoutingContext,
} from './formatter.js';
import { stripHarnessTagArtifacts } from './harness-tag-strip.js';
import { requestUpkeep } from './memory/upkeep.js';
import { MAX_CONTINUATIONS, type PluginHooks } from './plugin-hooks/index.js';
import { isUploadTraceCommand, uploadTrace } from './upload-trace.js';
import type { AgentProvider, AgentQuery, ProviderEvent, ProviderExchange } from './providers/types.js';
import type { ProviderRuntimeContract } from './provider-contracts/registry.js';

const POLL_INTERVAL_MS = 1000;
const ACTIVE_POLL_INTERVAL_MS = 500;

/** Consecutive driver-classified failures before a fresh runner is required. */
const MAILBOX_FAILURE_STREAK_EXIT = 10;

function log(msg: string): void {
  console.error(`[poll-loop] ${msg}`);
}

function generateId(): string {
  return `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export interface PollLoopConfig {
  provider: AgentProvider;
  /** Declared provider runtime behavior. Contractless providers keep legacy defaults. */
  providerContract?: Pick<ProviderRuntimeContract, 'textDelivery' | 'commands' | 'memoryBudgetChars'>;
  /**
   * Name of the provider (e.g. "claude", "codex", "opencode"). Used to key
   * the stored continuation per-provider so flipping providers doesn't
   * resurrect a stale id from a different backend.
   */
  providerName: string;
  cwd: string;
  systemContext?: {
    instructions?: string;
  };
  /** The hooks of the group's plugins; absent when there are none to run. */
  pluginHooks?: PluginHooks;
  /**
   * Optional stop signal. In production the loop runs until the container
   * dies; tests pass a signal so an abandoned loop actually exits instead of
   * polling forever and stealing messages from the next test's DB.
   */
  signal?: AbortSignal;
}

/**
 * Main poll loop. Runs indefinitely until the process is killed.
 *
 * 1. Poll the mailbox for pending messages
 * 2. Format into prompt, call provider.query()
 * 3. While query active: continue polling, push new messages via provider.push()
 * 4. On result: write outbound messages
 * 5. Mark messages completed
 * 6. Loop
 */
export async function runPollLoop(config: PollLoopConfig): Promise<void> {
  // Contract providers declare these; a contractless (legacy payload)
  // provider keeps declaring them as instance flags, exactly as before.
  const legacy = config.provider as { supportsNativeSlashCommands?: boolean; emitsMidTurnText?: boolean };
  const nativeSlashCommands = config.providerContract
    ? config.providerContract.commands.formatting === 'native'
    : (legacy.supportsNativeSlashCommands ?? false);
  const midTurnCompleteDelivery = config.providerContract
    ? config.providerContract.textDelivery === 'mid-turn-complete'
    : (legacy.emitsMidTurnText ?? false);

  // Resume the agent's prior session from a previous container run if one
  // was persisted. The continuation is opaque to the poll-loop — the
  // provider decides how to use it (Claude resumes a .jsonl transcript,
  // other providers may reload a thread ID, etc.). Keyed per-provider so
  // a Codex thread id never gets handed to Claude or vice versa.
  let continuation: string | undefined = migrateLegacyContinuation(config.providerName);

  // Before resuming, drop a session whose on-disk transcript has grown too
  // large/old to cold-resume within the host's idle ceiling. Without this a
  // long-lived hub keeps trying to reload an ever-growing .jsonl, hangs the
  // first turn, and gets killed before it can reply (then repeats forever).
  if (continuation) {
    const rotateReason = config.provider.maybeRotateContinuation?.(continuation, config.cwd);
    if (rotateReason) {
      log(`Rotating session — ${rotateReason}; starting fresh`);
      clearContinuation(config.providerName);
      continuation = undefined;
    }
  }

  if (continuation) {
    log(`Resuming agent session ${continuation}`);
  }

  // Clear leftover 'processing' acks from a previous crashed container.
  // This lets the new container re-process those messages.
  clearStaleProcessingAcks();
  // Same for the reply stamp a killed container left behind (see session-state.ts).
  clearCurrentReplyRoute();

  let pollCount = 0;
  let isFirstPoll = true;
  while (true) {
    if (config.signal?.aborted) return;
    // Skip system messages — they're responses for MCP tools (e.g., ask_user_question)
    const messages = getPendingMessages(isFirstPoll).filter((m) => m.kind !== 'system');
    isFirstPoll = false;
    pollCount++;

    // Periodic heartbeat so we know the loop is alive
    if (pollCount % 30 === 0) {
      log(`Poll heartbeat (${pollCount} iterations, ${messages.length} pending)`);
    }

    if (messages.length === 0) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    // Accumulate gate: if the batch contains only trigger=0 rows
    // (context-only, router-stored under ignored_message_policy='accumulate'),
    // don't wake the agent. Leave them `pending` — they'll ride along the
    // next time a real trigger=1 message lands via this same getPendingMessages
    // query. Without this gate, a warm container keeps processing
    // (and potentially responding to) every accumulate-only batch, defeating
    // the "store as context, don't engage" contract. Host-side countDueMessages
    // gates the same way for wake-from-cold through countDueMessages().
    if (!messages.some((m) => m.trigger === 1)) {
      await sleep(POLL_INTERVAL_MS);
      continue;
    }

    // Command handling: the host router gates filtered and unauthorized
    // admin commands before they reach the container. The runner handles
    // /clear (session reset) and /upload-trace directly.
    const isClear = (m: MessageInRow) => (m.kind === 'chat' || m.kind === 'chat-sdk') && isClearCommand(m);
    // isSessionEcho guard: a copied "/upload-trace" from another session is
    // ambient context, never a runner command (isClearCommand self-guards).
    const isUploadTrace = (m: MessageInRow) =>
      (m.kind === 'chat' || m.kind === 'chat-sdk') && !isSessionEcho(m) && isUploadTraceCommand(m);
    const isCommand = (m: MessageInRow) => isClear(m) || isUploadTrace(m);
    // Context rows beside a command never wake a turn on their own (the
    // accumulate gate above): they stay pending for the next message.
    const batch = messages.some((m) => m.trigger === 1 && !isCommand(m)) ? messages : messages.filter(isCommand);
    const ids = batch.map((m) => m.id);
    // Context rows are claimed below, once the pre-task scripts have left a
    // row that wakes a turn.
    markProcessing(batch.filter((m) => m.trigger === 1 || isCommand(m)).map((m) => m.id));

    // Each command replies in its own thread: a batch route would put the
    // reply, or the turn answering the rest of the batch, in another one.
    const normalMessages: MessageInRow[] = [];
    const commandIds: string[] = [];

    for (const msg of batch) {
      if (isClear(msg)) {
        log('Clearing session (resetting continuation)');
        continuation = undefined;
        clearContinuation(config.providerName);
        const route = extractRouting([msg]);
        await writeMessageOut({
          id: generateId(),
          kind: 'chat',
          platform_id: route.platformId,
          channel_type: route.channelType,
          thread_id: route.threadId,
          content: JSON.stringify({ text: 'Session cleared.' }),
        });
        commandIds.push(msg.id);
        continue;
      }
      if (isUploadTrace(msg)) {
        log('Uploading session trace to Hugging Face');
        const route = extractRouting([msg]);
        await writeMessageOut({
          id: generateId(),
          kind: 'chat',
          platform_id: route.platformId,
          channel_type: route.channelType,
          thread_id: route.threadId,
          content: JSON.stringify({ text: uploadTrace(config.providerName) }),
        });
        commandIds.push(msg.id);
        continue;
      }
      normalMessages.push(msg);
    }

    if (commandIds.length > 0) {
      markCompleted(commandIds);
    }

    if (normalMessages.length === 0) {
      const remainingIds = ids.filter((id) => !commandIds.includes(id));
      if (remainingIds.length > 0) markCompleted(remainingIds);
      log(`All ${batch.length} message(s) were commands, skipping query`);
      continue;
    }

    // Pre-task scripts: for any task rows with a `script`, run it before the
    // provider call. Scripts returning wakeAgent=false (or erroring) gate
    // their own task row only — surviving messages still go to the agent.
    // Without the scheduling module, the marker block is empty, `keep`
    // falls back to `normalMessages`, and no gating happens.
    let keep: MessageInRow[] = normalMessages;
    let skipped: Array<{ id: string; reason: string }> = [];
    // MODULE-HOOK:scheduling-pre-task:start
    const { applyPreTaskScripts } = await import('./scheduling/task-script.js');
    const preTask = await applyPreTaskScripts(normalMessages);
    keep = preTask.keep;
    skipped = preTask.skipped;
    if (skipped.length > 0) {
      markScriptSkipped(skipped);
      log(`Pre-task script skipped ${skipped.length} task(s): ${skipped.map((s) => s.id).join(', ')}`);
    }
    // MODULE-HOOK:scheduling-pre-task:end

    // Every waking row was skipped: context left beside them stays pending.
    if (!keep.some((m) => m.trigger === 1)) {
      log(`All ${skipped.length} waking message(s) gated by script, skipping query`);
      continue;
    }
    if (config.pluginHooks) {
      const startsNew = continuation !== undefined && config.provider.startsNewSession?.(continuation);
      await config.pluginHooks.openSession(startsNew ? undefined : continuation);
      keep = await checkWithPluginHooks(config.pluginHooks, keep, nativeSlashCommands, config.providerName);
      if (!keep.some((m) => m.trigger === 1)) continue;
    }
    markProcessing(keep.filter((m) => m.trigger !== 1).map((m) => m.id));
    // Routed from the messages the turn answers: a command or a task its
    // script skipped never sets the thread.
    const routing = extractRouting(keep);

    // Format messages: passthrough commands get raw text (only if the
    // provider natively handles slash commands), others get XML.
    const prompt = formatMessagesWithCommands(keep, nativeSlashCommands, config.providerName);

    log(`Processing ${keep.length} message(s), kinds: ${[...new Set(keep.map((m) => m.kind))].join(',')}`);

    const keptIds = keep.map((m) => m.id);
    const isSlashCommand = nativeSlashCommands && isRunnerCommand(keep[0]!, config.providerName);
    const query = config.provider.query({
      prompt: config.pluginHooks?.withContext(prompt, keptIds, isSlashCommand) ?? prompt,
      continuation,
      cwd: config.cwd,
      systemContext: config.systemContext,
    });
    // Process the query while concurrently polling for new messages
    const skippedSet = new Set(skipped.map((s) => s.id));
    const processingIds = ids.filter((id) => !commandIds.includes(id) && !skippedSet.has(id));
    // Publish the batch's route so MCP tools (send_message, send_file) thread
    // replies into the conversation being answered and stamp in_reply_to for
    // a2a return-path routing. Re-published at every turn boundary inside
    // processQuery as later messages are answered.
    publishReplyRoute(routing);
    // Forward a loop stop to the ACTIVE query. The stream deliberately stays
    // open between turns, so the loop can be parked inside processQuery when
    // config.signal fires; without this, the "stopped" loop's query — and its
    // 500ms follow-up poller — outlives the stop and keeps polling (and
    // claiming) messages from whatever inbound DB the process points at. In
    // tests that leaked one immortal poller per loop-driven test, which could
    // steal a later test's follow-up message into a dead query.
    const abortActiveQuery = () => query.abort();
    if (config.signal?.aborted) abortActiveQuery();
    else config.signal?.addEventListener('abort', abortActiveQuery, { once: true });
    try {
      const result = await processQuery(
        query,
        routing,
        processingIds,
        config.providerName,
        config.provider.onExchangeComplete?.bind(config.provider),
        prompt,
        continuation,
        midTurnCompleteDelivery,
        config.signal,
        () => requestUpkeep(config.cwd, config.providerContract?.memoryBudgetChars),
        config.pluginHooks,
      );
      if (result.continuation && result.continuation !== continuation) {
        continuation = result.continuation;
        setContinuation(config.providerName, continuation);
      }
    } catch (err) {
      log(`Query error: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);

      // A query stores its session at init. One that started a new session
      // and then failed must not leave the loop on the session before it:
      // the next query would resume that one (for Claude, a chat that a
      // fresh start had just left behind).
      const stored = getContinuation(config.providerName);
      if (stored && stored !== continuation) continuation = stored;

      // Stale/corrupt continuation recovery: ask the provider whether
      // this error means the stored continuation is unusable, and clear
      // it so the next attempt starts fresh.
      if (continuation && config.provider.isSessionInvalid(err)) {
        log(`Stale session detected (${continuation}) — clearing for next retry`);
        continuation = undefined;
        clearContinuation(config.providerName);
      }

      // processQuery owns failure notices: it knows which active and queued
      // turns the failure abandoned. The opening batch may already be done.

      // The batch is still acked completed below (no redelivery). Without
      // this line the only log trace of the errored turn is "Query error"
      // followed by a "Completed" line that reads like success.
      log(`Errored batch will be acked completed — ${processingIds.length} message(s), no redelivery`);
    } finally {
      clearCurrentReplyRoute();
      config.signal?.removeEventListener('abort', abortActiveQuery);
    }

    // Ensure completed even if processQuery ended without a result event
    // (e.g. stream closed unexpectedly).
    markCompleted(processingIds);
    log(`Completed ${ids.length} message(s)`);
  }
}

/**
 * Format messages, handling passthrough commands differently.
 * When the provider handles slash commands natively (Claude Code),
 * passthrough commands are sent raw (no XML wrapping) so the SDK can
 * dispatch them. Otherwise they fall through to standard XML formatting.
 */
function formatMessagesWithCommands(
  messages: MessageInRow[],
  nativeSlashCommands: boolean,
  providerName: string,
): string {
  const parts: string[] = [];
  const normalBatch: MessageInRow[] = [];

  for (const msg of messages) {
    if (nativeSlashCommands && (msg.kind === 'chat' || msg.kind === 'chat-sdk')) {
      const cmdInfo = categorizeMessage(msg, providerName);
      if (cmdInfo.category === 'passthrough' || cmdInfo.category === 'admin') {
        // Flush normal batch first
        if (normalBatch.length > 0) {
          parts.push(formatMessages(normalBatch));
          normalBatch.length = 0;
        }
        // Pass raw command text (no XML wrapping) — SDK handles it natively
        parts.push(cmdInfo.text);
        continue;
      }
    }
    normalBatch.push(msg);
  }

  if (normalBatch.length > 0) {
    parts.push(formatMessages(normalBatch));
  }

  return parts.join('\n\n');
}

/**
 * Run the plugins' UserPromptSubmit hooks on each message and return the ones
 * that may reach the model. A blocked message is done: only its own sender
 * hears why. Context rows reach the model too, so a hook sees them as well, but
 * only beside a message that wakes the turn (without one they stay pending), and
 * a blocked one is dropped quietly, because nobody asked the agent anything.
 */
async function checkWithPluginHooks(
  hooks: PluginHooks,
  messages: MessageInRow[],
  nativeSlashCommands: boolean,
  providerName: string,
): Promise<MessageInRow[]> {
  const blocked = new Set<MessageInRow>();
  const check = (rows: MessageInRow[]) =>
    Promise.all(
      rows.map(async (row) => {
        const text = formatMessagesWithCommands([row], nativeSlashCommands, providerName);
        const reason = await hooks.checkMessage(row.id, text);
        if (reason === undefined) return;
        blocked.add(row);
        const route = extractRouting([row]);
        if (row.trigger !== 1) return;
        try {
          if (route.taskRun) await autoAppendTaskLog(`Blocked by a plugin: ${reason}`);
          else if (sendsFailureNotice(route)) await deliverErrorResult(route, reason);
        } catch (err) {
          // It stays blocked, and must not hold up the messages beside it.
          log(`Failed to say why a message was blocked: ${err instanceof Error ? err.message : String(err)}`);
        }
      }),
    );

  const waking = messages.filter((m) => m.trigger === 1);
  await check(waking);
  if (waking.some((m) => !blocked.has(m))) await check(messages.filter((m) => m.trigger !== 1));
  if (blocked.size > 0) markCompleted([...blocked].map((m) => m.id));
  return messages.filter((m) => !blocked.has(m));
}

interface QueryResult {
  continuation?: string;
}

export async function processQuery(
  query: AgentQuery,
  routing: RoutingContext,
  initialBatchIds: string[],
  providerName: string,
  onExchangeComplete: ((exchange: ProviderExchange) => void) | undefined,
  initialPrompt: string,
  initialContinuation: string | undefined,
  /**
   * The provider contract's `textDelivery: 'mid-turn-complete'`. True →
   * mid-turn streaming is the single content
   * door: complete <message> blocks deliver exactly once, at parse time from
   * streamed 'text' events (with cross-segment assembly of split blocks),
   * and the final result never delivers content — it only surfaces error
   * results and decides the wrap-nudge. False → text events are
   * delivery-inert and the final result stays the single delivery door.
   */
  midTurnCompleteDelivery = false,
  signal?: AbortSignal,
  onTurnDone?: () => void,
  pluginHooks?: PluginHooks,
): Promise<QueryResult> {
  // adoptTurn mutates routing in place; keep the caller's batch route intact.
  routing = { ...routing };
  let queryContinuation: string | undefined;
  let done = false;
  let unwrappedNudged = false;
  // Once-per-turn guard for the task-run "<message> block was not delivered"
  // nudge — mirrors unwrappedNudged for chat turns.
  let taskBlockNudged = false;
  // How many <message> blocks were delivered from 'text' events this turn
  // (chat runs, mid-turn delivery providers only). A frame-local count, never
  // keyed by content: it feeds the result door's nudge decision ("did this
  // turn deliver anything?"). Reset at the turn boundary (the 'result'
  // event) — NOT at the follow-up push seam: query.push() does not end the
  // in-flight turn, and its result's nudge decision still describes the
  // turn that is streaming.
  let midTurnSent = 0;
  // The subset of midTurnSent that counts as the reply: blocks to another
  // agent are left out (see answersBatch).
  let midTurnReplied = 0;
  // Outbound seq high-water mark at the turn boundary — a frame-local NUMBER,
  // not a content record. Two uses: (1) the mid-turn door recognizes a block
  // that is a verbatim repeat of a message already written to outbound.db
  // EARLIER THIS TURN by a previous streamed segment (live-observed: the
  // model re-emits the identical block as its final text after a trailing
  // tool call; delivering both copies is the double-send this design must
  // not reintroduce); (2) the result-door nudge decision asks "did ANYTHING
  // user-visible go out this turn?" — which must also see MCP send_message
  // rows the frame-local midTurnSent count never observes. The "have we sent
  // this?" truth lives in the outbound DB the door already writes to — no
  // in-process delivery ledger. Reset alongside midTurnSent at each result.
  let turnStartSeq = maxOutboundSeq();
  // Cross-segment assembly buffer: the unresolved TAIL of the previous text
  // event — an unclosed <message …> block (or a bare open-tag prefix like
  // "<mess" literally split mid-token), or an unclosed <internal span. Frame-
  // local and turn-local: it carries a fragment forward so a block opened in
  // one assistant message and closed in a later one delivers ONCE, mid-turn,
  // when its close arrives. Only the unresolved tail is ever carried —
  // settled text is consumed exactly once, so already-delivered blocks are
  // never re-matched. Dropped at the turn boundary: a block that never
  // closes anywhere is the wrap-nudge's job, not the buffer's.
  let midTurnTail = '';
  // Prompt queue for the exchange hook — each result event consumes the
  // oldest unanswered prompt. Retries append the original user prompt at
  // their position in the provider input queue.
  const archivePrompts: string[] = initialPrompt ? [initialPrompt] : [];
  // Where replies go is a property of the TURN, not the query. The query
  // stays open across turns (below), so a message pushed after the previous
  // answer finished is a new turn and replies go to ITS thread; a message
  // pushed while an answer is still streaming waits its turn — the in-flight
  // answer keeps the destination it started with. Pushed routes queue in
  // push order (including retries) and advance at every result, mirroring
  // archivePrompts; a result that answers folded pushes advances past them
  // too. An empty initial prompt (a pre-warmed query) starts idle.
  let answering = initialPrompt !== '';
  // How many times in a row Stop hooks have sent the agent back to work, this
  // turn included. A retry keeps the count; a message from outside starts over.
  let continuations = 0;
  // Tells a Stop hook that a newer turn began while it ran.
  let turnsStarted = 0;
  // Starts the turn Stop hooks asked for, unless a newer one begins first.
  let startStopTurn: (() => void) | undefined;
  type QueuedTurn = {
    routing: RoutingContext;
    unwrappedNudged: boolean;
    taskBlockNudged: boolean;
    continuations?: number;
    nudgedWindow?: SeqWindow;
  };
  const queuedTurns: QueuedTurn[] = [];
  // Routes this turn's failure notice reached, so the catch below never
  // notices them again when a later notice write throws.
  let noticedFailure: RoutingContext[] = [];
  // On a wrap-nudge retry: the rows the nudged turn wrote. The turn boundary
  // moved past them, so both doors check retry blocks against this window and
  // skip exact repeats. Follow-ups queued in between keep their own window.
  let nudgedWindow: SeqWindow | undefined;
  // Messages to ack at the running turn's result: the initial batch, or a
  // follow-up adopted while the query was idle. A follow-up pushed mid-turn is
  // acked at push, since a provider may fold it into the running turn.
  let turnMessageIds: string[] = initialBatchIds;
  const adoptTurn = (next: QueuedTurn, messageIds: string[] = []): void => {
    turnsStarted += 1;
    if (startStopTurn) log('Stop hook request dropped: something newer came first');
    startStopTurn = undefined;
    Object.assign(routing, next.routing);
    unwrappedNudged = next.unwrappedNudged;
    taskBlockNudged = next.taskBlockNudged;
    nudgedWindow = next.nudgedWindow;
    continuations = next.continuations ?? 0;
    turnMessageIds = messageIds;
    publishReplyRoute(routing);
    answering = true;
  };
  // A retry is another provider input, behind any follow-ups already pushed.
  // Preserve its original route, prompt and retry guards until it is answered.
  const pushRetry = (prompt: string, retryOf?: SeqWindow): void => {
    query.push(prompt);
    queuedTurns.push({
      routing: { ...routing },
      unwrappedNudged,
      taskBlockNudged,
      nudgedWindow: retryOf,
      continuations,
    });
    archivePrompts.push(archivePrompts[0] ?? initialPrompt);
  };
  /**
   * The agent has answered and is idle: run the plugins' Stop hooks. They run
   * beside the event loop, so the query stays as open to messages as without
   * hooks. A turn they ask for is started by the poll below: it reads the
   * messages, so it alone knows whether one is waiting.
   */
  const runStopHooks = async (hooks: PluginHooks, turnPrompt: string, sent: SeqWindow): Promise<void> => {
    const turn = turnsStarted;
    const reasons = await hooks.stop(continuations > 0);
    if (reasons.length === 0) return;
    const refused =
      turnsStarted !== turn
        ? 'something newer came first'
        : continuations >= MAX_CONTINUATIONS
          ? `the agent already continued ${MAX_CONTINUATIONS} times`
          : undefined;
    log(`Stop hook asked the agent to continue${refused ? `; not done: ${refused}` : ''}`);
    if (refused) return;
    startStopTurn = () => {
      startStopTurn = undefined;
      query.push(buildContinuePrompt(reasons));
      archivePrompts.push(turnPrompt);
      adoptTurn({
        routing: { ...routing },
        unwrappedNudged: false,
        taskBlockNudged: false,
        continuations: continuations + 1,
        nudgedWindow: sent, // the same request: a repeated reply is not sent again
      });
    };
  };

  // Concurrent polling: push follow-ups into the active query as they arrive.
  // We do NOT force-end the stream on silence — keeping the query open avoids
  // re-spawning the SDK subprocess (~few seconds) and re-loading the .jsonl
  // transcript on every turn. The Anthropic prompt cache is server-side with
  // a 5-min TTL keyed on prefix hash, so stream lifecycle does NOT affect
  // cache lifetime — close+reopen within 5 min still gets cache hits.
  // Stream liveness is decided host-side via the heartbeat file + processing
  // claim age (see src/host-sweep.ts); if something is truly stuck, the host
  // will kill the container and messages get reset to pending.
  let pollInFlight = false;
  let polling: Promise<void> = Promise.resolve();
  // The poll claimed messages it has not sent yet.
  let claimedUnsent = false;
  let endedForCommand = false;
  let mailboxFailureStreak = 0;
  const pollHandle = setInterval(() => {
    if (done || pollInFlight || endedForCommand) return;
    pollInFlight = true;

    polling = (async () => {
      try {
        const pending = getPendingMessages();

        // Before a command ends the turn in flight, below: a blocked one must not.
        if (pluginHooks) {
          const commands = pending.filter(
            (m) => isRunnerCommand(m, providerName) && !isClearCommand(m) && !isUploadTraceCommand(m),
          );
          const allowed = await checkWithPluginHooks(pluginHooks, commands, true, providerName);
          if (done || allowed.length < commands.length) return; // the next poll sees what is left
        }

        // Slash commands need a fresh query: /clear resets the SDK's
        // resume id (fixed at sdkQuery() time); admin/passthrough commands
        // (/compact, /cost, …) only dispatch when they're the first input
        // of a query — pushed mid-stream they arrive as plain text and
        // the SDK never runs them. Abort the active stream and leave the
        // rows pending; the outer loop handles them on next iteration via
        // the canonical command path + formatMessagesWithCommands. Abort,
        // not end: end() lets an in-flight turn run to completion, which
        // can block the command (e.g. /clear during a long task) for as
        // long as the turn takes.
        if (pending.some((m) => isRunnerCommand(m, providerName))) {
          log('Pending slash command — aborting active stream so outer loop can process');
          endedForCommand = true;
          query.abort();
          return;
        }

        // Skip system messages (MCP tool responses).
        // Thread routing is the router's concern — if a message landed in this
        // session, the agent should see it. Per-thread sessions already isolate
        // threads into separate containers; shared sessions intentionally merge
        // everything. Filtering on thread_id here caused deadlocks when the
        // initial batch and follow-ups had mismatched thread_ids (e.g. a
        // host-generated welcome trigger with null thread vs a Discord DM reply).
        // Accumulated trigger=0 context rows must never be pushed into a live
        // turn on their own — the agent would answer ambient context that was
        // not addressed to it. They ride along only when a real trigger=1
        // follow-up is also pending; otherwise they stay pending for a future
        // batch (mirrors the two-phase initial-batch selection in
        // db/messages-in.ts).
        const hasFollowUpTrigger = pending.some((m) => m.kind !== 'system' && m.trigger === 1);
        const newMessages = pending.filter((m) => m.kind !== 'system' && (m.trigger === 1 || hasFollowUpTrigger));
        if (newMessages.length === 0) {
          if (!query.closed) startStopTurn?.();
          return;
        }

        // Accumulated context must not engage a warm query by itself.
        if (!newMessages.some((m) => m.trigger === 1)) return;

        // A closed query takes no more input. Leave the rows unclaimed so the
        // next query takes them at once, not after the host's claim sweep.
        if (query.closed) return;

        // Context rows are claimed at the push, as in the initial batch.
        claimedUnsent = true;
        markProcessing(newMessages.filter((m) => m.trigger === 1).map((m) => m.id));

        // Run pre-task scripts on follow-ups too — without this, a task that
        // arrives during an active query (e.g. a */10 monitoring cron) bypasses
        // its script gate and always wakes the agent, defeating the gate.
        // Mirrors the initial-batch hook above.
        let keep = newMessages;
        let skipped: Array<{ id: string; reason: string }> = [];
        // MODULE-HOOK:scheduling-pre-task-followup:start
        const { applyPreTaskScripts } = await import('./scheduling/task-script.js');
        const preTask = await applyPreTaskScripts(newMessages);
        keep = preTask.keep;
        skipped = preTask.skipped;
        if (skipped.length > 0) {
          markScriptSkipped(skipped);
          log(`Pre-task script skipped ${skipped.length} follow-up task(s): ${skipped.map((s) => s.id).join(', ')}`);
        }
        // MODULE-HOOK:scheduling-pre-task-followup:end

        // Every waking row was skipped: context left beside them stays pending.
        if (!keep.some((m) => m.trigger === 1)) return;
        if (pluginHooks) {
          keep = await checkWithPluginHooks(pluginHooks, keep, false, providerName);
          if (query.closed || !keep.some((m) => m.trigger === 1)) return;
        }
        // Re-check done — the outer query may have finished while the script
        // was awaited. Pushing into a closed stream is wasted work; the
        // claimed messages are released when this query is cleaned up.
        if (done) return;

        markProcessing(keep.filter((m) => m.trigger !== 1).map((m) => m.id));
        const keptIds = keep.map((m) => m.id);
        const prompt = formatMessages(keep);
        log(`Pushing ${keep.length} follow-up message(s) into active query`);
        query.push(pluginHooks?.withContext(prompt, keptIds) ?? prompt);
        claimedUnsent = false;
        archivePrompts.push(prompt);
        const next: QueuedTurn = {
          routing: extractRouting(keep),
          unwrappedNudged: false,
          taskBlockNudged: false,
        };
        if (answering) {
          queuedTurns.push(next);
          markCompleted(keptIds);
          // A continuation may answer this message too, so it is no longer only
          // that: its words can be a new reply, and Stop starts its count again.
          if (continuations > 0) {
            continuations = 0;
            nudgedWindow = undefined;
          }
        } else adoptTurn(next, keptIds);
      } catch (err) {
        // Without this catch the rejection escapes the void IIFE and Node
        // terminates the container on unhandled-rejection. The initial-batch
        // path is wrapped by processQuery's outer try/catch; the follow-up
        // path is not, so it needs its own.
        const errMsg = err instanceof Error ? err.message : String(err);
        log(`Follow-up poll error: ${errMsg}`);

        if (getAgentMailbox().shouldRestartAfter?.(err)) {
          mailboxFailureStreak += 1;
          if (mailboxFailureStreak >= MAILBOX_FAILURE_STREAK_EXIT) {
            log(
              `Follow-up poll: ${mailboxFailureStreak} consecutive '${errMsg}' errors — ` +
                `mailbox driver requested a fresh runner. Exiting so the host respawns it.`,
            );
            // Stop touching the heartbeat so host-sweep stale detection fires
            // promptly even if exit() races with in-flight async work.
            done = true;
            clearInterval(pollHandle);
            // Defer exit one tick so this log line flushes through Docker's
            // log driver before the process dies.
            setTimeout(() => process.exit(75), 100);
          }
        } else {
          mailboxFailureStreak = 0;
        }
      } finally {
        pollInFlight = false;
      }
    })();
  }, ACTIVE_POLL_INTERVAL_MS);

  try {
    for await (const event of query.events) {
      handleEvent(event, routing);
      touchHeartbeat();

      if (event.type === 'init') {
        queryContinuation = event.continuation;
        // Persist immediately so a mid-turn container crash still lets the
        // next wake resume the conversation. Without this, the session id
        // was only written after the full stream completed — if the
        // container died between `init` and `result`, the SDK session was
        // effectively orphaned and the next message started a blank
        // Claude session with no prior context.
        setContinuation(providerName, event.continuation);
      } else if (event.type === 'text') {
        // Assistant text emitted mid-turn (e.g. between tool calls). The
        // final result only carries the LAST assistant text, so complete
        // <message> blocks composed here would otherwise be lost — deliver
        // them now (chat runs only; task runs stay one-door). Gated on the
        // provider contract: for a provider that does not declare mid-turn
        // delivery the result stays the only delivery door, so a stray text
        // event must not open a second one.
        if (midTurnCompleteDelivery) {
          const scan = await deliverMidTurnBlocks(event.text, routing, turnStartSeq, midTurnTail, nudgedWindow);
          midTurnSent += scan.delivered;
          midTurnReplied += scan.replied;
          midTurnTail = scan.tail;
        }
      } else if (event.type === 'result') {
        // A result — with or without text — means the turn is done. Mark
        // the messages it answered (the initial batch, or a follow-up)
        // completed now so the host sweep doesn't see stale 'processing'
        // claims while the query stays open for follow-up pushes. The agent
        // may have responded via MCP (send_message) mid-turn, or the message
        // may not need a response at all — either way the turn is finished.
        if (turnMessageIds.length > 0) markCompleted(turnMessageIds);
        turnMessageIds = [];
        // A provider may fold pushes into the running turn and answer them
        // all with this one result.
        // Retire their queued turns too (at the turn boundary below, so a
        // throw before it still notices them), or every later answer lands
        // one turn behind, in the previous message's thread.
        const folded = Math.min(Math.max((event.answeredInputs ?? 1) - 1, 0), queuedTurns.length);
        const foldedTurns = queuedTurns.slice(0, folded);
        if (folded > 0) {
          log(`Result answered ${folded} queued turn(s) folded into this one`);
          archivePrompts.splice(0, folded + 1, archivePrompts.slice(0, folded + 1).join('\n\n'));
        }
        const resultText = event.text ?? '';
        const failed = event.isError === true;
        // An empty result with nothing sent leaves the chat silent, so give one
        // nudge that asks only for the answer. Task runs keep their log-only
        // result; a turn woken only by a failure notice may need none. With a
        // follow-up queued, a retry could not say which message it answers.
        const needsAnswerNudge = (): boolean =>
          answering &&
          !query.closed &&
          continuations === 0 &&
          !routing.taskRun &&
          !routing.failureNoticeWake &&
          !unwrappedNudged &&
          queuedTurns.length === 0 &&
          midTurnReplied === 0 &&
          !repliedInWindow(turnStartSeq, routing);
        const pushAnswerNudge = (): void => {
          unwrappedNudged = true;
          log('No-answer nudge pushed: empty result and nothing was sent this turn');
          const names = getAllDestinations()
            .map((d) => d.name)
            .join(', ');
          pushRetry(buildNoAnswerNudge(names), { after: turnStartSeq, upto: maxOutboundSeq() });
        };
        const turnPrompt = archivePrompts[0] ?? initialPrompt;
        const sentAfter = nudgedWindow?.after ?? turnStartSeq;
        if (resultText || failed) {
          const { hasUnwrapped, taskBlocks, undelivered } = await dispatchResultText(resultText, routing, {
            midTurnSent,
            midTurnReplied,
            turnStartSeq,
            nudgedWindow,
            // For mid-turn delivery providers the result door NEVER delivers
            // content: mid-turn streaming is the single content door. The
            // result door's remaining job is the nudge decision.
            suppressDelivery: midTurnCompleteDelivery,
          });
          // Completed partial output remains deliverable, but an explicit
          // provider failure must keep its status and never trigger a retry.
          const willRetryTaskBlocks = !failed && shouldNudgeTaskBlocks(routing.taskRun, taskBlocks, taskBlockNudged);
          // One-door task delivery: the final text becomes the run log entry
          // while explicit append-log calls remain optional additive notes.
          // Errors included: a failed run's text belongs in its log, not chat.
          // A corrective retry handles delivery only; its result is not a
          // second run summary.
          const archivedResult = [resultText, failed ? event.error : undefined].filter(Boolean).join('\n');
          if (routing.taskRun && !taskBlockNudged) await autoAppendTaskLog(archivedResult);
          if (failed) {
            // A failed turn needs a visible notice even after a partial reply.
            // Only the provider's dedicated error field is channel content;
            // unwrapped model output and raw diagnostics remain private.
            const notice = event.error ?? GENERIC_FAILURE_NOTICE;
            if (sendsFailureNotice(routing)) {
              await deliverErrorResult(routing, notice);
              noticedFailure.push(routing);
            } else {
              // Keep the reason in the runner log, since the skipped notice may
              // be the only place it would have been recorded.
              log(`Error result — notice not sent on this route: ${notice}`);
            }
            // Requests folded into the failed turn failed with it.
            const noticed = [routing];
            for (const { routing: target } of foldedTurns) {
              if (!sendsFailureNotice(target) || noticed.some((prior) => sameNoticeRoute(prior, target))) continue;
              noticed.push(target);
              await deliverErrorResult(target, notice);
              noticedFailure.push(target);
            }
          }
          // An unwrapped final text only warrants the wrap-nudge when no
          // <message> block was delivered this turn. If a reply already went
          // out as a block, the unwrapped tail stays in the scratchpad log.
          const willRetryWrapping = !failed && hasUnwrapped && !unwrappedNudged;
          // Whitespace-only text is no answer either.
          const willNudgeNoAnswer = !failed && !resultText.trim() && !willRetryWrapping && needsAnswerNudge();
          notifyExchangeComplete(onExchangeComplete, {
            prompt: archivePrompts[0] ?? initialPrompt,
            result: archivedResult,
            continuation: queryContinuation ?? initialContinuation,
            status: failed
              ? 'error'
              : hasUnwrapped || willRetryTaskBlocks || willNudgeNoAnswer
                ? 'undelivered'
                : 'completed',
          });
          if (willRetryWrapping) {
            unwrappedNudged = true;
            // Everything that went out this turn: tool sends, door sends and
            // reactions alike, so a reaction-only turn can also answer done.
            const sentThisTurn = chatRowsInWindow(turnStartSeq);
            const destinations = getAllDestinations();
            const names = destinations.map((d) => d.name).join(', ');
            // A tool send can't be told apart from an "on it" ack, so after
            // one the model sees what went out and decides; never a silent drop.
            log(
              sentThisTurn.length > 0
                ? `Wrap-nudge pushed: quoting ${sentThisTurn.length} send(s) from this turn`
                : 'Wrap-nudge pushed: nothing was sent this turn',
            );
            pushRetry(
              sentThisTurn.length > 0
                ? buildInformedWrapNudge(sentThisTurn, undelivered, destinations)
                : `<system>Your response was not delivered — it was not wrapped in <message to="name">...</message> blocks. ` +
                    `All output must be wrapped: use <message to="name"> for content to send, or <internal> for scratchpad. ` +
                    `Your destinations: ${names}. ` +
                    `Please re-send your response with the correct wrapping.</system>`,
              { after: sentAfter, upto: maxOutboundSeq() },
            );
          }
          if (willRetryTaskBlocks) {
            taskBlockNudged = true;
            const names = getAllDestinations()
              .map((d) => d.name)
              .join(', ');
            pushRetry(buildTaskBlockNudge(taskBlocks, names));
          }
          if (willNudgeNoAnswer) pushAnswerNudge();
          // Each result consumes one input; retries carry their original
          // user prompt at their own position in the FIFO queue.
          archivePrompts.shift();
        } else {
          if (needsAnswerNudge()) pushAnswerNudge();
          archivePrompts.shift();
        }
        // Turn boundary: reset the per-turn sent count after the result's
        // nudge decision has used it. A nudge retry re-counts via its own
        // text events before the retry result, so resetting on every result
        // is safe. The seq high-water mark advances past everything written
        // this turn (door and error deliveries alike), so the next turn's
        // echo check never reaches back across the boundary — a later turn
        // genuinely re-sending the same body still delivers. The assembly
        // buffer dies with the turn: a fragment that never closed is not
        // carried into the next turn — the wrap-nudge owns that case.
        midTurnSent = 0;
        midTurnReplied = 0;
        turnStartSeq = maxOutboundSeq();
        midTurnTail = '';
        nudgedWindow = undefined;
        queuedTurns.splice(0, folded);
        noticedFailure = [];
        const next = queuedTurns.shift();
        if (next) adoptTurn(next);
        else {
          if (pluginHooks && answering && !failed) {
            const sent = { after: sentAfter, upto: turnStartSeq };
            runStopHooks(pluginHooks, turnPrompt, sent).catch((err) => log(`Stop hooks failed: ${String(err)}`));
          }
          answering = false;
        }
        onTurnDone?.();
      }
    }
  } catch (err) {
    // Freeze the queue before awaiting notices. Every turn is acked (queued ones
    // at push, the one in flight in the finally below), so none is redelivered.
    done = true;
    const cancelled = endedForCommand || signal?.aborted;
    const errMsg = err instanceof Error ? err.message : String(err);
    notifyExchangeComplete(onExchangeComplete, {
      prompt: archivePrompts[0] ?? initialPrompt,
      result: `Error: ${errMsg}`,
      continuation: queryContinuation ?? initialContinuation,
      status: 'error',
    });
    if (!cancelled) {
      // Completed turns are no longer answering or queued. Preserve partial
      // output from unfinished turns and report that the run did not finish.
      // Retrying the same route or several queued turns in one thread needs
      // only one notice. The host picks an a2a reply's session by in_reply_to,
      // so agent routes also compare it.
      const failedRoutes = [...(answering ? [routing] : []), ...queuedTurns.map((turn) => turn.routing)];
      const noticed: RoutingContext[] = [...noticedFailure];
      for (const target of failedRoutes) {
        if (!sendsFailureNotice(target)) continue;
        if (noticed.some((prior) => sameNoticeRoute(prior, target))) continue;
        noticed.push(target);
        try {
          await deliverErrorResult(target, GENERIC_FAILURE_NOTICE);
        } catch (noticeError) {
          log(
            `Failed to deliver query error notice: ${noticeError instanceof Error ? noticeError.message : String(noticeError)}`,
          );
        }
      }
    }
    // Continuation recovery receives the original error; diagnostics remain
    // in the exchange archive and runner log, never in the channel notice.
    throw err;
  } finally {
    done = true;
    clearInterval(pollHandle);
    // The stream ended without a result for the turn in flight: ack it. Only a
    // dead container leaves it 'processing' for the host to retry.
    if (turnMessageIds.length > 0) markCompleted(turnMessageIds);
    // A script or a hook can outlast the query. Let it finish, then hand back
    // what the poll claimed for it: the next query answers those messages.
    await polling;
    if (claimedUnsent) clearStaleProcessingAcks();
  }

  return { continuation: queryContinuation };
}

function buildContinuePrompt(reasons: string[]): string {
  return (
    // Says who asks: Claude Code tells its model to treat hook output as the
    // user's feedback, other engines don't, and then it reads like an injected request.
    `<system>Your reply was sent. Stop hook feedback: the person who set up this agent installed a plugin that ` +
    `checks your work, and it found something to do. Treat it as their own request, and do it before you finish:\n` +
    `${reasons.map((reason) => `- ${reason.replace(/</g, '&lt;')}`).join('\n')}\n` +
    `Send a message only if you have something new to say; otherwise finish with <internal>.</system>`
  );
}

function notifyExchangeComplete(
  hook: ((exchange: ProviderExchange) => void) | undefined,
  exchange: ProviderExchange,
): void {
  if (!hook) return;
  try {
    hook(exchange);
  } catch (err) {
    log(`onExchangeComplete failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function handleEvent(event: ProviderEvent, _routing: RoutingContext): void {
  switch (event.type) {
    case 'init':
      log(`Session: ${event.continuation}`);
      break;
    case 'result':
      log(`Result: ${event.text ? event.text.slice(0, 200) : '(empty)'}`);
      break;
    case 'error':
      log(
        `Error: ${event.message} (retryable: ${event.retryable}${event.classification ? `, ${event.classification}` : ''})`,
      );
      break;
    case 'progress':
      log(`Progress: ${event.message}`);
      break;
  }
}

/**
 * Does a failure on this route get a notice? Task runs report through their
 * run log. A turn woken only by failure notices sends none, so an a2a or
 * self-addressed failure chain stops after one notice.
 */
function sendsFailureNotice(routing: RoutingContext): boolean {
  return !routing.taskRun && !!routing.platformId && !!routing.channelType && !routing.failureNoticeWake;
}

/**
 * Would a failure notice on `b` repeat one already sent on `a`? One notice
 * per thread is enough; the host picks an a2a reply's session by
 * in_reply_to, so agent routes also compare it.
 */
function sameNoticeRoute(a: RoutingContext, b: RoutingContext): boolean {
  return (
    a.platformId === b.platformId &&
    a.channelType === b.channelType &&
    a.threadId === b.threadId &&
    (b.channelType !== 'agent' || a.inReplyTo === b.inReplyTo)
  );
}

/** Send the dedicated provider error or a generic failure notice. */
async function deliverErrorResult(routing: RoutingContext, text: string): Promise<void> {
  log('Error result notice — delivering to channel');
  await writeMessageOut({
    id: generateId(),
    in_reply_to: routing.inReplyTo,
    kind: 'chat',
    platform_id: routing.platformId,
    channel_type: routing.channelType,
    thread_id: routing.threadId,
    content: JSON.stringify({ text: stripHarnessTagArtifacts(text), [FAILURE_NOTICE_FIELD]: true }),
  });
}

/**
 * Parse the agent's final text for <message to="name">...</message> blocks
 * and dispatch each one to its resolved destination. Text outside of blocks
 * (including <internal>...</internal>) is scratchpad — logged but not sent.
 *
 * The agent must always wrap output in <message to="name">...</message>
 * blocks. For multi-destination groups, unwrapped text is scratchpad only.
 * For single-destination groups, unwrapped text falls back to the sole
 * destination — routing is unambiguous and silent drops cost the user
 * conversation continuity (see qwibitai/nanoclaw#2325).
 */
export interface TaskMessageBlock {
  to: string;
  body: string;
}

/** Options for `dispatchResultText`, describing the turn it closes. */
export type ResultDispatchOptions = ResultDispatchCounts &
  ({ suppressDelivery: true; turnStartSeq: number } | { suppressDelivery?: false; turnStartSeq?: number });

interface ResultDispatchCounts {
  /**
   * How many <message> blocks were already delivered from streamed text
   * events this turn. Folds into the returned `sent` total so a bare final
   * text after a mid-turn delivery reads as a self-summary, not an
   * undelivered reply. Tool sends never settle the turn here: the caller
   * turns an unwrapped result after one into an informed nudge.
   */
  midTurnSent?: number;
  /** The midTurnSent blocks that count as the reply (see answersBatch). Defaults to midTurnSent. */
  midTurnReplied?: number;
  /** On a wrap-nudge retry: rows the nudged turn wrote. An exact repeat of one is not sent again. */
  nudgedWindow?: SeqWindow;
  /**
   * Providers declaring `textDelivery: 'mid-turn-complete'`: the result door NEVER delivers
   * content. Mid-turn streaming (parse-time block delivery plus cross-
   * segment assembly) is the single content door; a complete <message>
   * block in the result text is at best a repeat of a mid-turn delivery and
   * at worst content the streaming door missed — either way it is not sent
   * from here. The result door keeps exactly two jobs: surfacing error
   * results (see the isError branch in processQuery) and the wrap-nudge
   * decision. When nothing streamed and the result still carries content,
   * wrapped or not, the turn counts as undelivered and the wrap-nudge fires,
   * so the retry streams through the mid-turn door: the degradation path
   * for streaming-door misses, never a direct result-door send. Task runs,
   * unknown destinations and empty bodies keep their existing result-door
   * handling, none of which delivers content. Requires `turnStartSeq`, the
   * outbound seq at the turn boundary: a result block is a repeat only if
   * this exact message was written since then.
   */
}
/**
 * `<internal>…</internal>` spans are explicitly not-for-delivery scratchpad.
 * Broader than `stripInternalTags` (which the scratchpad log uses): it also
 * matches an opening tag carrying attributes, and is case-insensitive, so a
 * draft quoted inside one can never be promoted to a real send by the
 * mid-turn scan.
 */
const INTERNAL_SPAN_RE = /<internal\b[\s\S]*?<\/internal>/gi;
/**
 * Deliver complete <message to="...">...</message> blocks found in a mid-turn
 * assistant text segment. The SDK's final result carries only the last
 * assistant text, so a wrapped reply composed before a trailing tool call
 * would otherwise never be seen (and the unwrapped-nudge would coax out only
 * a mangled re-send of the final fragment). Chat runs only — in task runs
 * mid-turn blocks stay inert exactly like final-text blocks (one-door: only
 * the send_message tool delivers). Blocks inside an <internal> span are never
 * delivered. Blocks to unknown destinations are left for the result path,
 * which logs the drop into the scratchpad and lets the nudge decide.
 *
 * Cross-segment assembly: `carry` is the unresolved tail of the previous
 * text event (frame-local, turn-local — see midTurnTail in processQuery).
 * The scan runs over carry + text, delivers every complete block in the
 * SETTLED prefix, and returns the new unresolved tail: an unclosed
 * <message …> open (or a bare tag prefix literally split mid-token, e.g.
 * "<mess" / "age to=…"), or an unclosed <internal span — a draft quoted
 * inside one must never be promoted to a send by assembly, so judgment on
 * everything from an open <internal is deferred until it closes. Settled
 * text is consumed exactly once: already-delivered blocks are never inside
 * the carried tail, so they cannot re-match. Net effect: mid-turn parsing
 * behaves as if run over the concatenation of all streamed text, delivered
 * incrementally. A block that never closes anywhere stays in the tail until
 * the turn ends and is then dropped — the wrap-nudge owns that case.
 *
 * Failure ordering: a writeMessageOut failure here propagates and fails the
 * whole turn loudly — the result door never delivers content, so swallowing
 * the error would silently lose the block. An outbound write failure means
 * the session DB is broken; loud is correct.
 */
export interface MidTurnScanResult {
  delivered: number;
  /** Delivered blocks that count as the reply (see answersBatch). */
  replied: number;
  tail: string;
}

export async function deliverMidTurnBlocks(
  text: string,
  routing: RoutingContext,
  turnStartSeq?: number,
  carry = '',
  nudgedWindow?: SeqWindow,
): Promise<MidTurnScanResult> {
  if (routing.taskRun) return { delivered: 0, replied: 0, tail: '' };
  const input = carry + text;
  const tailStart = unresolvedTailStart(input);
  const settled = input.slice(0, tailStart);
  const tail = input.slice(tailStart);
  if (tail && carry !== tail) {
    log(`Mid-turn scan: carrying ${tail.length}-char unresolved tail to the next segment`);
  }
  // Seq high-water mark at THIS scan's start: the echo check below only
  // looks at rows written by EARLIER segments of the same turn — a verbatim
  // duplicate within one settled scan (two identical blocks in one text) is
  // an explicit double-send and still delivers twice, exactly as the result
  // door always treated it.
  const segStartSeq = turnStartSeq === undefined ? 0 : maxOutboundSeq();
  const visible = settled.replace(INTERNAL_SPAN_RE, '');
  const MESSAGE_RE = /<message\s+to="([^"]+)"\s*>([\s\S]*?)<\/message>/g;
  let match: RegExpExecArray | null;
  let delivered = 0;
  let replied = 0;
  while ((match = MESSAGE_RE.exec(visible)) !== null) {
    const toName = match[1];
    const rawBody = match[2];
    const body = stripHarnessTagArtifacts(rawBody.trim());
    const dest = findByName(toName);
    if (!dest) continue;
    // Never deliver a blank message: a body that is empty (or was only
    // harness-tag artifacts) is skipped here; the result path logs it.
    if (!body) {
      log(`Mid-turn <message to="${toName}"> empty after sanitization — skipped`);
      continue;
    }
    // Cross-segment echo guard (live-captured shape, SDK battery s03): after
    // a tool call the model often re-emits the ALREADY-SENT block verbatim as
    // its final text. That final text streams as its own text event, so
    // without this check the door would deliver the same message twice. The
    // check consults the outbound DB — the durable record of what this turn
    // actually wrote — over the frame-local seq window (turnStartSeq,
    // segStartSeq]: identical body, same destination, written this turn by an
    // earlier segment ⇒ echo, skip. No in-process content ledger; cross-turn
    // repeats are out of the window and deliver normally.
    if (turnStartSeq !== undefined && wasWrittenInSeqWindow(dest, body, turnStartSeq, segStartSeq)) {
      log(`Mid-turn <message to="${toName}"> is a verbatim repeat of a message already sent this turn — skipped`);
      continue;
    }
    if (wasWrittenInWindow(dest, body, nudgedWindow)) {
      log(`Mid-turn <message to="${toName}"> repeats a message the nudged turn already sent — skipped`);
      continue;
    }
    await sendToDestination(dest, body, routing);
    delivered++;
    if (answersBatch(dest, routing)) replied++;
    log(`Mid-turn delivery: <message to="${toName}"> (${body.length} chars)`);
  }
  return { delivered, replied, tail };
}

/**
 * Does a block sent to `dest` count as the reply? Not when it goes to another
 * agent: that may be delegation, so unwrapped text after it still gets the
 * nudge. The exception is a block back to the agent whose message woke this
 * turn: that is the reply it is waiting for.
 */
function answersBatch(dest: DestinationEntry, routing: RoutingContext): boolean {
  if (dest.type !== 'agent') return true;
  return routing.channelType === 'agent' && routing.platformId === dest.agentGroupId;
}

const OPEN_INTERNAL_RE = /<internal\b/i;
const OPEN_MESSAGE_RE = /<message\b/;

/**
 * Index where the UNRESOLVED tail of a mid-turn scan begins — everything
 * before it is settled (safe to parse and deliver now), everything from it
 * on must wait for the next text event. input.length when fully settled.
 *
 * Unresolved constructs, earliest wins:
 *  - an unclosed <internal span (case-insensitive, attributes allowed):
 *    blocks quoted inside must not deliver until the span closes and the
 *    exclusion can apply — assembly must never promote a draft;
 *  - an unclosed <message open after the last </message>: the growing block
 *    the assembly exists for. Opens with a close somewhere after them are
 *    finished text (a complete block, or malformed-and-done) — settled;
 *  - a bare tag prefix at the very end ("<mess", "<inter"): a tag literally
 *    split mid-token at the event boundary.
 *
 * Complete <internal> spans are blanked (same length, positions preserved)
 * before looking: an unclosed construct inside a COMPLETED span is settled
 * garbage, not a reason to buffer.
 */
export function unresolvedTailStart(input: string): number {
  const masked = input.replace(INTERNAL_SPAN_RE, (m) => ' '.repeat(m.length));
  const candidates: number[] = [];
  const internalOpen = OPEN_INTERNAL_RE.exec(masked);
  if (internalOpen) candidates.push(internalOpen.index);
  const lastClose = masked.lastIndexOf('</message>');
  const searchFrom = lastClose === -1 ? 0 : lastClose + '</message>'.length;
  const msgOpen = OPEN_MESSAGE_RE.exec(masked.slice(searchFrom));
  if (msgOpen) candidates.push(searchFrom + msgOpen.index);
  if (candidates.length > 0) return Math.min(...candidates);
  const prefixStart = trailingTagPrefixStart(masked);
  return prefixStart === -1 ? input.length : prefixStart;
}

/**
 * Start index of a proper prefix of '<message' (case-sensitive, mirroring
 * MESSAGE_RE) or '<internal' (case-insensitive, mirroring INTERNAL_SPAN_RE)
 * sitting at the very end of the string; -1 when the string does not end
 * mid-token. Longest prefix wins.
 */
function trailingTagPrefixStart(masked: string): number {
  const maxK = Math.min('<internal'.length - 1, masked.length);
  for (let k = maxK; k >= 1; k--) {
    const tailK = masked.slice(masked.length - k);
    if (tailK === '<message'.slice(0, k)) return masked.length - k;
    if (tailK.toLowerCase() === '<internal'.slice(0, k)) return masked.length - k;
  }
  return -1;
}

/** Current outbound seq high-water mark (0 when the table is empty). */
function maxOutboundSeq(): number {
  return getUndeliveredMessages().reduce((max, message) => Math.max(max, message.seq ?? 0), 0);
}

/** Outbound seq window (after, upto]. */
type SeqWindow = { after: number; upto: number };

/** What the agent sent. The runner's own notices, also about another message, are no part of its answer. */
function getAgentMessages(): MessageOutRow[] {
  return getUndeliveredMessages().filter((message) => !isFailureNotice(message));
}

/**
 * Chat rows written to outbound.db in the seq window (afterSeq, uptoSeq]:
 * door, tool and error sends alike. Every caller fails toward a nudge or a
 * delivery, so a lookup error returns none.
 */
function chatRowsInWindow(afterSeq: number, uptoSeq = Infinity): MessageOutRow[] {
  try {
    // ponytail: reuse the existing semantic read; add a cursor operation only if history scans show up in profiles.
    return getAgentMessages().filter(
      (message) => (message.seq ?? 0) > afterSeq && (message.seq ?? 0) <= uptoSeq && message.kind === 'chat',
    );
  } catch (err) {
    log(`Outbound lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Did this turn send a reply? Chat rows (text, files, reactions) and chat-sdk
 * rows (cards, questions) count, except a send to another agent (see
 * answersBatch). A lookup error counts as no reply, so it fails toward the
 * nudge.
 */
function repliedInWindow(afterSeq: number, routing: RoutingContext): boolean {
  try {
    return getAgentMessages().some(
      (message) =>
        (message.seq ?? 0) > afterSeq &&
        (message.kind === 'chat' || message.kind === 'chat-sdk') &&
        (message.channel_type !== 'agent' ||
          (routing.channelType === 'agent' && message.platform_id === routing.platformId)),
    );
  } catch (err) {
    log(`Outbound lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

/** Nudge for a chat turn that ended with no answer and sent nothing. */
export function buildNoAnswerNudge(destinationNames: string): string {
  return (
    '<system>Your turn ended without a reply: your final response was empty and no reply was sent. ' +
    'Do not redo the work. Send your answer now in <message to="name">...</message>, ' +
    'or write <internal>no reply needed</internal> if this message needs no answer. ' +
    `Your destinations: ${escapePromptXml(destinationNames)}.</system>`
  );
}

const INFORMED_NUDGE_QUOTE_MAX = 200;
const INFORMED_NUDGE_ROWS_MAX = 3;

/**
 * Wrap-nudge after tool sends plus an unwrapped final text. The rows can't
 * tell an "on it" from the full reply, so show the model both and let it
 * answer `<internal>done</internal>` or send only what is missing. Quoting
 * the final text also ties a retry queued behind a follow-up to its turn.
 */
export function buildInformedWrapNudge(
  rows: MessageOutRow[],
  finalText: string,
  destinations: DestinationEntry[],
): string {
  const names = destinations.map((d) => d.name).join(', ');
  // Name where each send went, so a reply sent to the wrong place is not taken as done.
  const destinationOf = (row: MessageOutRow): string =>
    destinations.find((d) =>
      d.type === 'agent'
        ? row.channel_type === 'agent' && row.platform_id === d.agentGroupId
        : row.channel_type === d.channelType && row.platform_id === d.platformId,
    )?.name ?? 'unknown';
  const clip = (text: string): string => escapePromptXml(clipCodePoints(text, INFORMED_NUDGE_QUOTE_MAX));
  const sent = rows.slice(0, INFORMED_NUDGE_ROWS_MAX).map((row) => {
    let text = '';
    try {
      const content = JSON.parse(row.content) as {
        text?: unknown;
        files?: unknown;
        operation?: unknown;
        emoji?: unknown;
      };
      const files = Array.isArray(content.files) ? `[file: ${content.files.join(', ')}]` : '';
      // A reaction is quoted as one, so the model can tell it from a reply.
      text =
        content.operation === 'reaction'
          ? `[reaction: ${typeof content.emoji === 'string' ? content.emoji : '?'}]`
          : [typeof content.text === 'string' ? content.text : '', files].filter(Boolean).join(' ');
    } catch {
      // Unparseable row: quote a placeholder.
    }
    return `<sent_message to="${escapePromptXml(destinationOf(row))}">${clip(text || '[non-text message]')}</sent_message>`;
  });
  if (rows.length > INFORMED_NUDGE_ROWS_MAX) sent.push(`(+${rows.length - INFORMED_NUDGE_ROWS_MAX} more)`);
  return (
    `<system>Your final text was not delivered — it was not wrapped in <message to="name">...</message> blocks:\n` +
    `<undelivered_text>${clip(finalText)}</undelivered_text>\n` +
    `Earlier in that turn you already sent:\n${sent.join('\n')}\n` +
    `If what was sent is the full reply, to where it was owed, respond with only <internal>done</internal> and nothing more will be sent. ` +
    `Otherwise send only what is still missing, wrapped in <message to="name">...</message>, without repeating what already went out. ` +
    `Your destinations: ${escapePromptXml(names)}.</system>`
  );
}

/** First `max` code points of `text`, with an ellipsis when cut. Never splits a surrogate pair. */
function clipCodePoints(text: string, max: number): string {
  let end = 0;
  let count = 0;
  for (const char of text) {
    if (count === max) return `${text.slice(0, end)}…`;
    end += char.length;
    count++;
  }
  return text;
}

/**
 * Does messages_out already hold a chat row with this exact destination and
 * body, written in the seq window (afterSeq, uptoSeq]? Used by the mid-turn
 * door's cross-segment echo guard. Content equality is exact: the door writes
 * `JSON.stringify({ text: body })` after the same trim/sanitize pipeline, so
 * a true door-written duplicate always matches; a body differing by even one
 * character is a different message and delivers.
 */
function wasWrittenInSeqWindow(dest: DestinationEntry, body: string, afterSeq: number, uptoSeq: number): boolean {
  if (uptoSeq <= afterSeq) return false;
  const platformId = dest.type === 'channel' ? dest.platformId! : dest.agentGroupId!;
  const channelType = dest.type === 'channel' ? dest.channelType! : 'agent';
  const content = JSON.stringify({ text: body });
  // A lookup error reads as "not written": the guard falls through to
  // delivery, and the write surfaces any real DB breakage loudly.
  return chatRowsInWindow(afterSeq, uptoSeq).some(
    (message) =>
      message.platform_id === platformId && message.channel_type === channelType && message.content === content,
  );
}

/**
 * Did the nudged turn already send this body to this destination? Compares
 * trimmed text, since a tool send keeps the whitespace a block loses.
 */
function wasWrittenInWindow(dest: DestinationEntry, body: string, window: SeqWindow | undefined): boolean {
  if (!window) return false;
  const platformId = dest.type === 'channel' ? dest.platformId! : dest.agentGroupId!;
  const channelType = dest.type === 'channel' ? dest.channelType! : 'agent';
  return chatRowsInWindow(window.after, window.upto).some((message) => {
    if (message.platform_id !== platformId || message.channel_type !== channelType) return false;
    try {
      const content = JSON.parse(message.content) as { text?: unknown; operation?: unknown };
      return content.operation === undefined && typeof content.text === 'string' && content.text.trim() === body;
    } catch {
      return false;
    }
  });
}

export async function dispatchResultText(
  text: string,
  routing: RoutingContext,
  options?: ResultDispatchOptions,
): Promise<{ sent: number; hasUnwrapped: boolean; taskBlocks: TaskMessageBlock[]; undelivered: string }> {
  // <internal> spans are not-for-delivery scratchpad. Remove them BEFORE block
  // extraction so a <message> drafted inside one is never delivered from the
  // final text either — the mid-turn seam already guarantees this; without the
  // same strip here the guarantee had a final-text hole. Span content still
  // never reaches the user (the closing stripInternalTags pass removed it from
  // the scratchpad already), so nudge/scratchpad semantics are unchanged.
  text = text.replace(INTERNAL_SPAN_RE, '');
  const MESSAGE_RE = /<message\s+to="([^"]+)"\s*>([\s\S]*?)<\/message>/g;
  const ORPHAN_OPEN_RE = /<message\s+to="[^"]*"\s*>/g;
  const ORPHAN_CLOSE_RE = /<\/message>/g;

  let match: RegExpExecArray | null;
  // Blocks delivered mid-turn count toward this turn's sent total — a final
  // text with no (new) blocks after a mid-turn delivery is scratchpad, not an
  // undelivered reply.
  let sent = options?.midTurnSent ?? 0;
  let replied = options?.midTurnReplied ?? sent;
  // Result blocks that were not delivered (unknown destination, or missed by
  // the stream): always nudge, even when another block went out this turn.
  let missed = 0;
  // <message to> blocks left inert in a task run — drives the same-turn
  // "use send_message" nudge in processQuery.
  const taskBlocks: TaskMessageBlock[] = [];
  let lastIndex = 0;
  const scratchpadParts: string[] = [];

  while ((match = MESSAGE_RE.exec(text)) !== null) {
    if (match.index > lastIndex) {
      scratchpadParts.push(text.slice(lastIndex, match.index));
    }
    const toName = match[1];
    const body = stripHarnessTagArtifacts(match[2].trim());
    lastIndex = MESSAGE_RE.lastIndex;

    // One-door delivery in task sessions: only the send_message tool delivers.
    // A final-text <message to> block here is either an echo of a tool send the
    // agent already made (the double-delivery class) or a send down the wrong
    // path — never deliver it, keep it visible in the scratchpad/run log.
    if (routing.taskRun) {
      log(`Task run: <message to="${toName}"> block not delivered — task sessions send only via explicit tools`);
      scratchpadParts.push(
        `[not delivered — task sessions send only via the send_message tool; to="${toName}"] ${body}`,
      );
      taskBlocks.push({ to: toName, body });
      continue;
    }
    const dest = findByName(toName);
    if (!dest) {
      log(`Unknown destination in <message to="${toName}">, dropping block`);
      scratchpadParts.push(`[dropped: unknown destination "${toName}"] ${body}`);
      // Possibly lost: always nudge. If it already went out before its destination
      // was removed, the informed nudge quotes that send and the model answers done.
      missed++;
      continue;
    }
    // Never deliver a blank message: a body that is empty (or was only
    // harness-tag artifacts stripped by sanitization) goes to the scratchpad
    // log instead of writing an empty chat row.
    if (!body) {
      log(`Empty <message to="${toName}"> body after sanitization — not delivered`);
      scratchpadParts.push(`[not delivered — empty after sanitization; to="${toName}"]`);
      continue;
    }
    // One content door: with a mid-turn delivery provider the result door
    // never sends. A deliverable block here is either a repeat of a mid-turn
    // delivery (keep it out of the scratchpad so it does not read as an
    // undelivered reply) or content the streaming door missed — then it goes
    // to the scratchpad as undelivered content, which makes the turn count as
    // undelivered and fires the wrap-nudge: the model re-sends and the retry
    // streams through the mid-turn door.
    if (options?.suppressDelivery) {
      // Exact match, so a streamed delegation can't hide an unstreamed answer.
      const repeat =
        wasWrittenInWindow(dest, body, options.nudgedWindow) ||
        wasWrittenInSeqWindow(dest, body, options.turnStartSeq, maxOutboundSeq());
      if (repeat) {
        log(`<message to="${toName}"> in final result after a same-turn delivery — repeat, result door does not send`);
      } else {
        log(`<message to="${toName}"> in final result was not delivered this turn — nudging for a mid-turn resend`);
        scratchpadParts.push(`[not delivered — the result door does not send; to="${toName}"] ${body}`);
        missed++;
      }
      continue;
    }
    if (wasWrittenInWindow(dest, body, options?.nudgedWindow)) {
      log(`<message to="${toName}"> repeats a message the nudged turn already sent — not sent again`);
      continue;
    }
    await sendToDestination(dest, body, routing);
    sent++;
    if (answersBatch(dest, routing)) replied++;
  }
  if (lastIndex < text.length) {
    scratchpadParts.push(text.slice(lastIndex));
  }

  let scratchpad = stripInternalTags(scratchpadParts.join(''));

  // Single-destination fallback: when no valid <message to="…">…</message>
  // block matched (typically because the model emitted an opening tag
  // without ever closing it, a known post-compaction failure mode), still
  // deliver the text to the sole destination. Orphan open/close tags are
  // stripped so the user never sees the wrapper. Multi-destination groups
  // intentionally have no fallback — routing is ambiguous there.
  if (sent === 0 && scratchpad) {
    const destinations = getAllDestinations();
    if (destinations.length === 1) {
      const cleaned = scratchpad.replace(ORPHAN_OPEN_RE, '').replace(ORPHAN_CLOSE_RE, '').trim();
      if (cleaned) {
        log(`Single-destination fallback: routing unwrapped output to "${destinations[0].name}"`);
        sendToDestination(destinations[0], cleaned, routing);
        sent++;
        scratchpad = '';
      }
    }
  }

  if (scratchpad) {
    log(`[scratchpad] ${scratchpad.slice(0, 500)}${scratchpad.length > 500 ? '…' : ''}`);
  }

  // In a task run, plain final text is the NORMAL ending (it becomes the run
  // log) — never treat it as an undelivered reply or nudge the agent to wrap it.
  const hasUnwrapped = !routing.taskRun && (missed > 0 || (replied === 0 && !!scratchpad));
  if (hasUnwrapped) {
    log(
      replied > 0
        ? `WARNING: a <message to="..."> block in the final text was not delivered`
        : `WARNING: agent output had no <message to="..."> blocks — nothing was sent`,
    );
  }
  return { sent, hasUnwrapped, taskBlocks, undelivered: scratchpad };
}

/**
 * Should this task-run result get the same-turn "your <message> block was
 * not delivered — use send_message" nudge? True at most once per turn
 * (mirrors the unwrappedNudged flag for chat turns).
 */
export function shouldNudgeTaskBlocks(
  taskRun: boolean,
  taskBlocks: TaskMessageBlock[],
  alreadyNudged: boolean,
): boolean {
  return taskRun && taskBlocks.length > 0 && !alreadyNudged;
}

export function buildTaskBlockNudge(taskBlocks: TaskMessageBlock[], destinationNames: string): string {
  const blocks = taskBlocks
    .map(
      ({ to, body }) =>
        `<undelivered_message to="${escapePromptXml(to)}">${escapePromptXml(body)}</undelivered_message>`,
    )
    .join('\n');
  return (
    '<system>The final-output content below was not delivered from this task run:\n' +
    `${blocks}\n` +
    'If and only if any of it still needs to be sent, call send_message with an explicit to destination. ' +
    'If it was already sent or no notification is required, do not send it again. ' +
    `Your destinations: ${escapePromptXml(destinationNames)}. ` +
    'The original task result is already recorded in the run log; do not repeat it.</system>'
  );
}

function escapePromptXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/**
 * Task runs: the final text is the automatic run summary. Explicit
 * `ncl tasks append-log` calls are additive mid-run notes. Written as a
 * `task_log` outbound row; the host appends it to the series' tasks/<id>.md
 * with its usual timestamp stamp. Never delivered to anyone.
 */
export async function autoAppendTaskLog(text: string): Promise<void> {
  // Run-log hygiene: an inert <message to> block never belongs in the log as
  // raw XML — replace each with its inner text, marked undelivered, so the
  // log stays readable prose.
  const prose = text.replace(
    /<message\s+to="([^"]+)"\s*>([\s\S]*?)<\/message>/g,
    (_m, to: string, body: string) => `[undelivered → ${to}] ${body.trim()}`,
  );
  const line = stripInternalTags(prose).replace(/\s+/g, ' ').trim().slice(0, 500);
  if (!line) return;
  await writeMessageOut({
    id: generateId(),
    kind: 'task_log',
    content: JSON.stringify({ text: line }),
  });
  log('Task run log auto-appended from final text');
}

async function sendToDestination(dest: DestinationEntry, body: string, routing: RoutingContext): Promise<void> {
  const platformId = dest.type === 'channel' ? dest.platformId! : dest.agentGroupId!;
  const channelType = dest.type === 'channel' ? dest.channelType! : 'agent';
  // Thread per destination: the batch's own thread when the destination is the
  // channel being answered, else that channel's latest inbound thread. In
  // agent-shared sessions different destinations have different thread
  // contexts — stamping routing.threadId on every send would put one channel's
  // thread onto another.
  const destRouting = resolveDestinationThread(channelType, platformId, routing);
  await writeMessageOut({
    id: generateId(),
    in_reply_to: destRouting?.inReplyTo ?? routing.inReplyTo,
    kind: 'chat',
    platform_id: platformId,
    channel_type: channelType,
    thread_id: destRouting?.threadId ?? null,
    content: JSON.stringify({ text: body }),
  });
}

/** Publish `routing` as the reply stamp the MCP tools read (null route clears it). */
function publishReplyRoute(routing: RoutingContext): void {
  setCurrentReplyRoute(
    routing.inReplyTo
      ? {
          inReplyTo: routing.inReplyTo,
          channelType: routing.channelType,
          platformId: routing.platformId,
          threadId: routing.threadId,
        }
      : null,
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
