/**
 * Sweep hook for recurring tasks.
 *
 * Every sweep tick, find `messages_in` rows that are `completed` AND still
 * have a `recurrence` cron expression. For each, compute the next run via
 * cron-parser, then arm the next occurrence atomically (insert a fresh
 * pending row copying series_id forward + clear the recurrence on the
 * original, one durable step via `armNextTask`) so a crash between the two
 * writes can never leave the series both armed and re-clonable.
 *
 * Called from `src/reconcile-session.ts` inside `MODULE-HOOK:scheduling-recurrence`.
 * When scheduling ships inline (current state through PR #7), the hook is a
 * direct dynamic import. When scheduling moves to the modules branch in
 * PR #8, the install skill re-fills the marker on install.
 */
import { resolveGroupTimezone } from '../../container-config.js';
import { log } from '../../log.js';
import type { Session } from '../../types.js';
import type { InboundMailbox } from '../../mailbox/index.js';
import { parseCronExpression } from './cron.js';
import { appendRunLog } from './run-log.js';
import { parseTaskContent } from './task-content.js';

// Consecutive pre-task-script failures (the series' trailing FAILED runs —
// derived from occurrence rows, no stored counter) throttle a broken monitor
// script instead of letting it wake a container at raw cron cadence forever.
// A deliberate wakeAgent=false gate is a normal completed run and never backs
// off. Mirrors the stuck-message retry in host-sweep.ts (BACKOFF_BASE_MS
// doubling, MAX_TRIES → failed): fail loud, don't spin.
const SCRIPT_FAIL_PAUSE_CAP = 8;
const SCRIPT_BACKOFF_CAP_MIN = 60;

/** 2, 4, 8, 16, 32, 60, 60… minutes for fails = 1, 2, 3… */
export function scriptBackoffMinutes(fails: number): number {
  return Math.min(2 * 2 ** (fails - 1), SCRIPT_BACKOFF_CAP_MIN);
}

/** Host-written line in the series run log — no agent session exists to call
 *  append-log when a script-gated series is auto-paused. Uses the shared
 *  appendRunLog helper (one writer format); appendRunLog throws on a bad
 *  series charset or a missing agent group, and the sweep must not crash
 *  over a log line, so failures are logged and swallowed. */
async function appendHostTaskNote(agentGroupId: string, seriesId: string, note: string): Promise<void> {
  try {
    await appendRunLog(agentGroupId, seriesId, note);
  } catch (err) {
    log.warn('Could not append host task note to run log', { agentGroupId, seriesId, err });
  }
}

export async function handleRecurrence(inDb: InboundMailbox, session: Session): Promise<void> {
  const recurring = inDb.getCompletedRecurring();
  // Unpinned series follow group changes on their next run.
  let groupTimezone: string | undefined;

  for (const msg of recurring) {
    try {
      const tz =
        parseTaskContent(msg.content).scheduleTimezone ??
        (groupTimezone ??= await resolveGroupTimezone(session.agent_group_id));
      // Interpret the cron expression in the schedule's or group's timezone. v1 did this
      // (src/v1/task-scheduler.ts:20-49); without it, a task written "0 9 * * *"
      // by an agent running in a user's local TZ fires at 09:00 UTC instead of
      // 09:00 user-local.
      const newId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      let cronNext: Date;
      try {
        cronNext = parseCronExpression(msg.recurrence, { tz }).next().toDate();
      } catch (err) {
        // A schedule that cannot produce a next run would fail again on every
        // sweep. Re-arm PAUSED so the series stays listed and
        // `ncl tasks update --recurrence` can repair it in place.
        await inDb.armNextTask(msg.id, {
          id: newId,
          seriesId: msg.seriesId,
          processAfter: new Date().toISOString(),
          recurrence: msg.recurrence,
          content: msg.content,
          status: 'paused',
        });
        const reason = err instanceof Error ? err.message : String(err);
        await appendHostTaskNote(
          session.agent_group_id,
          msg.seriesId,
          `auto-paused: the schedule \`${msg.recurrence}\` cannot be read (${reason}) (host); fix it with \`ncl tasks update --id ${msg.seriesId} --recurrence "<cron>"\`, then \`ncl tasks resume ${msg.seriesId}\``,
        );
        log.error('Task series auto-paused: schedule cannot be read', {
          seriesId: msg.seriesId,
          recurrence: msg.recurrence,
          sessionId: session.id,
          err,
        });
        continue;
      }

      const scriptFails = inDb.trailingFailedRuns(msg.seriesId);

      if (scriptFails >= SCRIPT_FAIL_PAUSE_CAP) {
        // Re-arm PAUSED at the cron time so `ncl tasks resume` revives the
        // series in place; leave the why in the run log.
        await inDb.armNextTask(msg.id, {
          id: newId,
          seriesId: msg.seriesId,
          processAfter: cronNext.toISOString(),
          recurrence: msg.recurrence,
          content: msg.content,
          status: 'paused',
        });
        await appendHostTaskNote(
          session.agent_group_id,
          msg.seriesId,
          `auto-paused after ${scriptFails} consecutive script failures (host); fix the script, then \`ncl tasks resume ${msg.seriesId}\``,
        );
        log.warn('Task series auto-paused: script keeps failing', {
          seriesId: msg.seriesId,
          scriptFails,
          sessionId: session.id,
        });
        continue;
      }

      const backoffAt = scriptFails > 0 ? Date.now() + scriptBackoffMinutes(scriptFails) * 60_000 : 0;
      const nextRun = new Date(Math.max(cronNext.getTime(), backoffAt)).toISOString();

      await inDb.armNextTask(msg.id, {
        id: newId,
        seriesId: msg.seriesId,
        processAfter: nextRun,
        recurrence: msg.recurrence,
        content: msg.content,
      });

      log.info('Inserted next recurrence', {
        originalId: msg.id,
        newId,
        seriesId: msg.seriesId,
        nextRun,
        ...(scriptFails > 0 && { scriptFails, backoffMin: scriptBackoffMinutes(scriptFails) }),
        sessionId: session.id,
      });
    } catch (err) {
      // A cron string can't fix itself. Clearing the recurrence retires the
      // dead row in place — otherwise it re-parses and errors on every sweep
      // tick, forever, and the series' next run never comes.
      try {
        clearRecurrence(inDb, msg.id);
      } catch (clearErr) {
        log.error('Failed to clear malformed recurrence after parse error', {
          messageId: msg.id,
          err: clearErr,
        });
      }
      log.error('Cleared malformed recurrence after parse failure', {
        messageId: msg.id,
        recurrence: msg.recurrence,
        err,
      });
    }
  }
}
