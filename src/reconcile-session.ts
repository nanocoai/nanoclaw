/**
 * Per-session reconcile — one session's maintenance pass, extracted from the
 * host sweep so it can run per key instead of only inside the global tick.
 * `reconcileSession(sessionId)` is the `ReconcileFn` shape from
 * src/reconcile.ts: level-triggered, reads current state, a missing or
 * closed session is a clean no-op.
 *
 * Stuck / idle detection (replaces the old IDLE_TIMEOUT setTimeout + 10-min
 * heartbeat threshold):
 *
 *   If the container isn't running and there are 'processing' rows left over
 *   (e.g. it crashed mid-turn) → reset them to pending with backoff +
 *   tries++. Existing retry machinery does the rest.
 *
 *   If the container IS running:
 *     1. Absolute ceiling: heartbeat age > max(30 min, current_bash_timeout)
 *        → kill. Covers the "alive but silent for 30 min" case. Extended
 *        only while Bash is declared as running longer, honouring the
 *        user's own timeout directive. Kill then resets processing rows.
 *        When no heartbeat file exists yet, falls back to the tracked
 *        container spawn time so a container that goes idle without ever
 *        reaching an SDK event —
 *        and so never writes a heartbeat — still ages out instead of
 *        living forever (see decideStuckAction's grace-period comment).
 *
 *        Deferred while there is fresh work: a message claimed within the
 *        claim tolerance, or due unclaimed messages that all arrived within
 *        it, so a new message does not stop the container about to answer it.
 *
 *     2. Message-scoped stuck: for each 'processing' row, tolerance =
 *        max(60s, current_bash_timeout_ms_if_Bash_running). If
 *        (claim_age > tolerance) AND (heartbeat_mtime <= status_changed)
 *        → kill + reset this message + tries++. Semantics: "container
 *        claimed a message and went quiet past tolerance since the claim."
 */
import fs from 'fs';

import { getSessionClaim } from './db/coordination.js';
import { getSession, isTaskThread, updateSession } from './db/sessions.js';
import { getAgentGroup } from './db/agent-groups.js';
import { ABSOLUTE_CEILING_MS_RAW, CLAIM_STUCK_MS_RAW } from './config.js';
import { log } from './log.js';
import { heartbeatPath, withExistingMailboxSession } from './session-manager.js';
import {
  getContainerStartedAtMs,
  hasHostRuntime,
  isContainerRunning,
  killContainer,
  mayHaveUnregisteredContainer,
} from './container-runner.js';
import { requestWake } from './request-wake.js';
import type { Session } from './types.js';
import { getAgentMailbox, type ContainerState, type InboundMailbox, type OutboundMailbox } from './mailbox/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// One global env override per timer, read once at host start like every other
// NANOCLAW_* setting. Anything that is not a whole number of ms inside
// [min, 24 h] is refused with a warning and the built-in default is used.
function envOverrideMs(name: string, raw: string, defaultMs: number, minMs: number): number {
  if (raw === '') return defaultMs;
  const parsed = /^\d+$/.test(raw) ? Number(raw) : NaN;
  if (Number.isNaN(parsed) || parsed < minMs || parsed > DAY_MS) {
    log.warn(`Ignoring ${name}=${raw}: expected an integer between ${minMs} and ${DAY_MS} ms; using ${defaultMs}`);
    return defaultMs;
  }
  return parsed;
}

// Absolute idle ceiling for a running container. If the heartbeat file hasn't
// been touched in this long, the container is either stuck or doing genuinely
// nothing — kill and restart on the next inbound. Override with
// NANOCLAW_ABSOLUTE_CEILING_MS (60 s .. 24 h).
export const ABSOLUTE_CEILING_MS = envOverrideMs(
  'NANOCLAW_ABSOLUTE_CEILING_MS',
  ABSOLUTE_CEILING_MS_RAW,
  30 * 60 * 1000,
  60 * 1000,
);
// Stuck tolerance window applied per 'processing' claim — "did we see any
// signs of life since this message was claimed?" Override with
// NANOCLAW_CLAIM_STUCK_MS (10 s .. 24 h).
export const CLAIM_STUCK_MS = envOverrideMs('NANOCLAW_CLAIM_STUCK_MS', CLAIM_STUCK_MS_RAW, 60 * 1000, 10 * 1000);
const MAX_TRIES = 5;
const BACKOFF_BASE_MS = 5000;

export type StuckDecision =
  | { action: 'ok' }
  | { action: 'kill-ceiling'; heartbeatAgeMs: number; ceilingMs: number }
  | { action: 'kill-claim'; messageId: string; claimAgeMs: number; toleranceMs: number };

/**
 * Pure decision for whether a running container should be killed this sweep
 * tick. Inputs are all deterministic; filesystem and mailbox reads happen in the
 * caller.
 */
export function decideStuckAction(args: {
  now: number;
  heartbeatMtimeMs: number; // 0 when heartbeat file absent
  containerStartedAtMs?: number; // fallback when heartbeat file absent
  containerState: ContainerState | null;
  claims: Array<{ messageId: string; statusChanged: string }>;
  /** Due trigger messages the container has not claimed yet. */
  unclaimedDue?: Array<{ messageId: string; dueSince: string }>;
}): StuckDecision {
  const { now, heartbeatMtimeMs, containerStartedAtMs, containerState, claims, unclaimedDue = [] } = args;
  const declaredBashMs = bashTimeoutMs(containerState);
  const tolerance = Math.max(CLAIM_STUCK_MS, declaredBashMs ?? 0);
  const isFresh = (iso: string): boolean => {
    const at = Date.parse(iso);
    if (Number.isNaN(at)) return false;
    const age = now - at;
    return age >= 0 && age <= tolerance;
  };

  // Ceiling check prefers the heartbeat file's mtime. A freshly-spawned
  // container hasn't had any SDK activity yet so no heartbeat file exists —
  // if we treated that as infinitely stale we'd kill every container within
  // seconds of spawn. But "no heartbeat file" isn't only a spawn-grace-period
  // signal: a container can also finish its one turn (or find nothing to do)
  // without its poll loop ever reaching an SDK event, in which case a
  // heartbeat file is never created for the rest of that container's life,
  // and it sits alive-but-idle forever, immune to this check. Falling back
  // to the container's spawn timestamp gives fresh spawns the same grace
  // period as before (age starts at ~0) while still aging out a
  // container that never ticks. Genuinely-dead containers that never wrote a
  // heartbeat AND have no session record are caught by the separate
  // "container process not running" cleanup path, not here. If a fresh
  // container is hanging at the gate (claimed a message but never did
  // anything) the claim-stuck check below handles it independently of this
  // fallback.
  const effectiveHeartbeatMs = heartbeatMtimeMs !== 0 ? heartbeatMtimeMs : (containerStartedAtMs ?? 0);
  if (effectiveHeartbeatMs !== 0) {
    const heartbeatAge = now - effectiveHeartbeatMs;
    const ceiling = Math.max(ABSOLUTE_CEILING_MS, declaredBashMs ?? 0);
    // Fresh work defers the ceiling. All unclaimed messages must be fresh, so
    // new arrivals cannot keep alive a container that is not picking work up.
    const freshWork =
      claims.some((c) => isFresh(c.statusChanged)) ||
      (unclaimedDue.length > 0 && unclaimedDue.every((m) => isFresh(m.dueSince)));
    if (heartbeatAge > ceiling && !freshWork) {
      return { action: 'kill-ceiling', heartbeatAgeMs: heartbeatAge, ceilingMs: ceiling };
    }
  }

  for (const claim of claims) {
    const claimedAt = Date.parse(claim.statusChanged);
    if (Number.isNaN(claimedAt)) continue;
    const claimAge = now - claimedAt;
    if (claimAge <= tolerance) continue;
    if (heartbeatMtimeMs > claimedAt) continue;
    return { action: 'kill-claim', messageId: claim.messageId, claimAgeMs: claimAge, toleranceMs: tolerance };
  }

  return { action: 'ok' };
}

/** A per-task session with no live tasks and no running container is spent → close it. */
export function shouldCloseTaskSession(
  threadId: string | null,
  containerRunning: boolean,
  liveTaskCount: number,
): boolean {
  return isTaskThread(threadId) && !containerRunning && liveTaskCount === 0;
}

/** Reconcile one session against current state. Missing/closed sessions no-op. */
export async function reconcileSession(sessionId: string): Promise<void> {
  const session = await getSession(sessionId);
  if (!session || session.status !== 'active') return;
  await reconcileActiveSession(session);
}

async function reconcileActiveSession(session: Session, afterRecovery = false): Promise<void> {
  const agentGroup = await getAgentGroup(session.agent_group_id);
  if (!agentGroup) return;

  try {
    let dueCount = 0;
    let shouldWake = false;
    const exists = await withExistingMailboxSession(agentGroup.id, session.id, async (mailbox) => {
      // Only unsettled inbound rows can still change; skipping the full ack
      // history keeps this sweep O(open work), not O(session lifetime).
      const unsettled = mailbox.getUnsettledMessageIds();
      if (unsettled.length > 0) mailbox.applyProcessingAcks(mailbox.getTerminalProcessingAcks(unsettled));
      dueCount = mailbox.countDueMessages();
      shouldWake = dueCount > 0 && !isContainerRunning(session.id);
      if (!shouldWake) {
        await maintainSessionMailbox(mailbox, session, agentGroup.id);
      }
      return true;
    });
    if (!exists) return;

    if (!shouldWake) return;

    // Waking refreshes routing through the mailbox. Keep it outside the
    // session transaction so serialized implementations do not re-enter
    // themselves while the sweep still owns the session.
    log.info('Waking container for due messages', { sessionId: session.id, count: dueCount });
    await requestWake(session, 'due-message');

    await withExistingMailboxSession(agentGroup.id, session.id, async (mailbox) => {
      await maintainSessionMailbox(mailbox, session, agentGroup.id);
    });
  } catch (err) {
    if (!afterRecovery && (await recoverResidue(err, agentGroup.id, session))) {
      // Read cleanly now: run the sweep once more so due messages wake this tick.
      await reconcileActiveSession(session, true);
      return;
    }
    log.error('Session mailbox sweep failed', {
      agentGroupId: agentGroup.id,
      sessionId: session.id,
      err,
    });
  }
}

/**
 * A container killed mid-write can leave residue that makes every host read of
 * the session fail (for SQLite, a hot outbound journal). The failure comes
 * before the due-message count, so without this the session would never be
 * woken, and its messages and tasks would wait for an unrelated inbound
 * message (upstream #4056). Clears it through the mailbox's writable path
 * (the one deleteOrphanProcessingClaims already uses) only while no runtime
 * can be writing it (`mayHaveUnregisteredContainer`). The error itself proves
 * nothing: where file locks do not cross the VM (Docker Desktop), a live
 * container mid-write reads the same as a dead one, and clearing its journal
 * corrupts the database. Spawns nothing. Never throws; true when residue was
 * cleared.
 */
async function recoverResidue(err: unknown, agentGroupId: string, session: Session): Promise<boolean> {
  try {
    if (!getAgentMailbox().isRecoverableResidue?.(err)) return false;
    if (await mayHaveUnregisteredContainer(session.id)) return false;
    const recovered = await withExistingMailboxSession(agentGroupId, session.id, (mailbox) => {
      // Checked again with no await before the writable open: a wake may have
      // started a spawn while the mailbox session opened.
      if (!mailbox.recoverResidue || hasHostRuntime(session.id)) return false;
      mailbox.recoverResidue();
      return true;
    });
    if (!recovered) return false;
    log.warn('Cleared crash residue in session storage', { agentGroupId, sessionId: session.id });
    return true;
  } catch (recoveryErr) {
    log.error('Session storage recovery failed', { agentGroupId, sessionId: session.id, err: recoveryErr });
    return false;
  }
}

async function maintainSessionMailbox(
  mailbox: InboundMailbox & OutboundMailbox,
  session: Session,
  agentGroupId: string,
): Promise<void> {
  const alive = isContainerRunning(session.id);
  if (alive) {
    await enforceRunningContainerSla(mailbox, mailbox, session, agentGroupId);
  }
  // Not registered is not the same as not running: a container that survived a
  // host restart still owns its claims until it is adopted or gone. Taking them
  // would run its message twice, and the delete writes to a database it may be
  // writing. Asked only when there is a claim to clear.
  if (!alive && mailbox.getProcessingClaims().length > 0 && !(await mayHaveUnregisteredContainer(session.id))) {
    // A wake may have started during the await; its container cleans up at start.
    if (!hasHostRuntime(session.id)) {
      resetStuckProcessingRows(mailbox, mailbox, session, 'container not running');
    }
  }

  // MODULE-HOOK:scheduling-recurrence:start
  const { handleRecurrence } = await import('./modules/scheduling/recurrence.js');
  await handleRecurrence(mailbox, session);
  // MODULE-HOOK:scheduling-recurrence:end

  if (isTaskThread(session.thread_id)) {
    const spent = () =>
      shouldCloseTaskSession(session.thread_id, isContainerRunning(session.id), mailbox.countLiveTasks());
    // Nothing sweeps a closed session, so closing it under a survivor of a host
    // restart would leave that container unsupervised.
    if (
      spent() &&
      !(await mayHaveUnregisteredContainer(session.id)) &&
      // A wake may have started, or a task been added, during the await.
      !hasHostRuntime(session.id) &&
      spent()
    ) {
      await updateSession(session.id, { status: 'closed' });
      log.info('Closed spent task session', { sessionId: session.id, threadId: session.thread_id });
    }
  }

  // MODULE-HOOK:cross-session-echo-prune:start
  try {
    const { pruneEchoBacklog } = await import('./modules/cross-session-context/index.js');
    const pruned = pruneEchoBacklog(mailbox);
    if (pruned > 0) log.info('Pruned session-echo backlog', { sessionId: session.id, pruned });
  } catch (err) {
    log.error('Echo backlog prune failed', { sessionId: session.id, err });
  }
  // MODULE-HOOK:cross-session-echo-prune:end
}

function heartbeatMtimeMs(agentGroupId: string, sessionId: string): number {
  const hbPath = heartbeatPath(agentGroupId, sessionId);
  try {
    return fs.statSync(hbPath).mtimeMs;
  } catch {
    return 0;
  }
}

function bashTimeoutMs(state: ContainerState | null): number | null {
  if (!state || state.currentTool !== 'Bash') return null;
  return state.toolDeclaredTimeoutMs;
}

/**
 * The incarnation gate: evidence that predates the current incarnation's
 * durable claim time is not evidence against this container. A heartbeat
 * mtime older than the claim is the previous incarnation's file — treated as
 * absent, so the spawn-time fallback gives the fresh container its grace. A
 * processing claim older than the claim time was inherited from a crashed
 * predecessor — its age is measured from this incarnation's start, so the
 * fresh container gets a full tolerance window to clear it before it can
 * kill. Replaces the old wake-tick grace flag: the fence is a durable fact
 * about when this incarnation began, not volatile "we just woke it"
 * bookkeeping — it survives restarts and applies on every pass, not only the
 * one that issued the wake.
 */
async function enforceRunningContainerSla(
  inDb: InboundMailbox,
  outDb: OutboundMailbox,
  session: Session,
  agentGroupId: string,
): Promise<void> {
  let incarnationStartMs = 0;
  const claimRow = await getSessionClaim(session.id);
  if (claimRow?.claimed_at) {
    const parsed = Date.parse(claimRow.claimed_at);
    if (!Number.isNaN(parsed)) incarnationStartMs = parsed;
  }

  const rawHeartbeatMs = heartbeatMtimeMs(agentGroupId, session.id);
  const gatedHeartbeatMs = rawHeartbeatMs >= incarnationStartMs ? rawHeartbeatMs : 0;
  const gatedClaims = outDb.getProcessingClaims().map((claim) => {
    const claimedAt = Date.parse(claim.statusChanged);
    if (Number.isNaN(claimedAt) || claimedAt >= incarnationStartMs) return claim;
    return { ...claim, statusChanged: new Date(incarnationStartMs).toISOString() };
  });

  const claimedIds = new Set(gatedClaims.map((c) => c.messageId));
  const decision = decideStuckAction({
    now: Date.now(),
    heartbeatMtimeMs: gatedHeartbeatMs,
    containerStartedAtMs: getContainerStartedAtMs(session.id),
    containerState: outDb.getContainerState(),
    claims: gatedClaims,
    unclaimedDue: inDb.getDueInboundMessages().filter((m) => !claimedIds.has(m.messageId)),
  });

  if (decision.action === 'ok') return;

  if (decision.action === 'kill-ceiling') {
    // Most ceiling kills reap an idle container; warn only when one cuts off a claimed message.
    const fields = { sessionId: session.id, heartbeatAgeMs: decision.heartbeatAgeMs, ceilingMs: decision.ceilingMs };
    if (gatedClaims.length === 0) {
      log.info('Stopping idle container past absolute ceiling', fields);
    } else {
      log.warn('Killing container past absolute ceiling', { ...fields, claimsInFlight: gatedClaims.length });
    }
    killContainer(session.id, 'absolute-ceiling');
    resetStuckProcessingRows(inDb, outDb, session, 'absolute-ceiling');
    return;
  }

  log.warn('Killing container — message claimed then silent', {
    sessionId: session.id,
    messageId: decision.messageId,
    claimAgeMs: decision.claimAgeMs,
    toleranceMs: decision.toleranceMs,
  });
  killContainer(session.id, 'claim-stuck');
  resetStuckProcessingRows(inDb, outDb, session, 'claim-stuck');
}

export function _resetStuckProcessingRowsForTesting(
  inDb: InboundMailbox,
  outDb: OutboundMailbox,
  session: Session,
  reason: string,
): void {
  resetStuckProcessingRows(inDb, outDb, session, reason);
}

function resetStuckProcessingRows(
  inDb: InboundMailbox,
  outDb: OutboundMailbox,
  session: Session,
  reason: string,
): void {
  const claims = outDb.getProcessingClaims();
  const now = Date.now();
  for (const { messageId } of claims) {
    const msg = inDb.getMessageForRetry(messageId, 'pending');
    if (!msg) continue;

    // Already rescheduled for a future retry — don't bump tries again. The
    // wake path (sweep step 2) will fire when process_after elapses and a
    // fresh container will clean the orphan claim on startup.
    if (msg.processAfter && Date.parse(msg.processAfter) > now) continue;

    if (msg.tries >= MAX_TRIES) {
      inDb.markMessageFailed(msg.id);
      log.warn('Message marked as failed after max retries', {
        messageId: msg.id,
        sessionId: session.id,
        reason,
      });
    } else {
      const backoffMs = BACKOFF_BASE_MS * Math.pow(2, msg.tries);
      const backoffSec = Math.floor(backoffMs / 1000);
      inDb.retryWithBackoff(msg.id, backoffSec);
      log.info('Reset stale message with backoff', {
        messageId: msg.id,
        tries: msg.tries,
        backoffMs,
        reason,
      });
    }
  }

  // Drop the orphan 'processing' rows. Without this, the next sweep tick
  // would re-read them, see the old status_changed timestamp, conclude the
  // freshly respawned container is stuck, and SIGKILL it before its
  // agent-runner has a chance to run clearStaleProcessingAcks() on startup.
  try {
    const cleared = outDb.deleteOrphanProcessingClaims();
    if (cleared > 0) {
      log.info('Cleared orphan processing claims', { sessionId: session.id, cleared, reason });
    }
  } catch (err) {
    log.warn('Failed to clear orphan processing claims', { sessionId: session.id, err });
  }
}
