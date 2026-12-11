/**
 * Recovery from a model safeguard refusal (#4625).
 *
 * When the model's safeguard refuses a turn, Claude Code retries once on a
 * fallback model and, for the main thread, swaps the session to that model
 * for good. The refused exchange stays in the transcript, so every later turn
 * that resumes the session is flagged again and the chat is dead until
 * someone sends /clear.
 *
 * Recovery is provider-internal:
 * - a refusal whose fallback answered: put the session back on the
 *   configured model, nothing else changes;
 * - a refusal that ended the turn: end the query and resume the next one at
 *   the last chain entry before the refused user message (`resumeSessionAt`),
 *   so the refused exchange and the model swap are gone from the history;
 * - a refusal we cannot place (no refused uuid, transcript unreadable, or a
 *   container restarted into an already-poisoned session): start a fresh
 *   session. The agent's memory files carry what matters.
 *
 * The rewind is also checked by Claude Code itself (`resumeDropsTurn`): if
 * anything other than the refused turn would be dropped (a follow-up the
 * session took in mid-turn), it refuses the resume, and the next query starts
 * fresh instead. Plain resume is not an option there: the refused exchange
 * would still be in the history. The pending recovery is saved next to the
 * transcripts, one file per session, and removed only once the next query has
 * started, so a container restart in between keeps it.
 *
 * A rewind drops one turn. When the very next turn is refused too, the
 * history that was kept is what the safeguard objects to (a chat that was
 * already dead before this code ran, or flagged content in an older,
 * answered turn), and rewinding again would loop for ever. The next query
 * then starts fresh.
 *
 * A rewind that keeps failing before the query starts, for whatever reason,
 * is given up after `MAX_REWIND_ATTEMPTS` tries: the chat must not stay dead
 * because a rejection arrived in a shape this file does not recognise.
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * Matches the error text Claude Code ends a refused turn with, e.g.
 * "API Error: Opus 4.8's safeguards flagged this message." The structured
 * `model_refusal_*` events are preferred; this covers turns that fail with
 * only the text (a resumed session already on the fallback model gets an
 * `invalid_request` error and no refusal event).
 */
const SAFEGUARD_TEXT_RE = /safeguards (?:flagged|stopped)/i;

export function isSafeguardRefusalText(text: string | null | undefined): boolean {
  return !!text && SAFEGUARD_TEXT_RE.test(text);
}

/** What the provider remembers between a refused turn and the next query. */
export interface PendingRefusalRecovery {
  /** Session the refusal happened in. */
  sessionId: string;
  /** The refused user message, when the SDK identified it. */
  refusedUserMessageUuid: string | null;
  category: string | null;
  /** The turn right after a rewind was refused too: the kept history is the problem. */
  historyRefused?: boolean;
  /** Queries already started on this rewind that never reached `init`. */
  rewindAttempts?: number;
}

/**
 * Two, not one: a container killed before the SDK starts is no fault of the
 * rewind, and its restart should get the same rewind once more.
 */
export const MAX_REWIND_ATTEMPTS = 2;

/**
 * Claude Code's answer when the `resumeDropsTurn` check fails. It is final:
 * the same rewind fails every time, so the next query must start fresh.
 */
const RESUME_REJECTED_PREFIX = 'Resume rejected by --resume-drops-turn:';

export function isResumeRejectedText(text: string | null | undefined): boolean {
  return !!text && text.trimStart().startsWith(RESUME_REJECTED_PREFIX);
}

/** Channel notice when the rewind was refused and the chat starts over. */
export const RESUME_REJECTED_NOTICE =
  "I couldn't pick the chat back up after the blocked message, so I've started a fresh conversation. Please send your last message again.";

/** Channel notice when a second refusal in a row means the chat starts over. */
export const HISTORY_REFUSED_NOTICE =
  "The AI model's safety filter blocked this message too, so I've started a fresh conversation. Earlier messages in this chat are no longer in view.";

/** How the next query should start after a refusal. */
export type RefusalResume =
  | { kind: 'rewind'; resumeSessionAt: string; dropsTurn: string }
  | { kind: 'fresh'; reason: string };

/**
 * Channel notice for a refused turn. The refusal itself is correct and stays;
 * the notice says so plainly, and that the chat still works.
 */
export const SAFEGUARD_REFUSAL_NOTICE =
  "I couldn't answer that one: the AI model's safety filter blocked the request. I've set it aside, so you can keep chatting normally.";

/**
 * Find the fork point for a rewind: the chain entry the refused user message
 * hangs off (its `parentUuid`). `resumeSessionAt` keeps entries up to and
 * including that uuid, which drops the refused turn and everything after it.
 *
 * Returns null when the transcript cannot be read, the refused message is not
 * in it, or it has no parent (the refusal was the first turn).
 */
export function findRewindPoint(transcriptPath: string, refusedUserMessageUuid: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return null;
  }
  for (const line of content.split('\n')) {
    if (!line.includes(refusedUserMessageUuid)) continue;
    try {
      const entry = JSON.parse(line) as { uuid?: string; parentUuid?: string | null };
      if (entry.uuid === refusedUserMessageUuid) return entry.parentUuid ?? null;
    } catch {
      // A torn or foreign line: keep looking.
    }
  }
  return null;
}

/** Decide how to resume after a refusal; `transcriptPath` is null when it could not be found. */
export function planRefusalResume(pending: PendingRefusalRecovery, transcriptPath: string | null): RefusalResume {
  if (pending.historyRefused) return { kind: 'fresh', reason: 'refused again right after a rewind' };
  if (!pending.refusedUserMessageUuid) return { kind: 'fresh', reason: 'refused message not identified' };
  if (!transcriptPath) return { kind: 'fresh', reason: 'transcript not found' };
  if ((pending.rewindAttempts ?? 0) >= MAX_REWIND_ATTEMPTS) {
    return { kind: 'fresh', reason: `the rewind did not start in ${MAX_REWIND_ATTEMPTS} tries` };
  }
  const at = findRewindPoint(transcriptPath, pending.refusedUserMessageUuid);
  return at
    ? { kind: 'rewind', resumeSessionAt: at, dropsTurn: pending.refusedUserMessageUuid }
    : { kind: 'fresh', reason: 'no entry before the refused turn' };
}

const RECOVERY_DIRECTORY = 'nanoclaw-refusal-recovery';

/** One file per session: every session of an agent group shares the config directory. */
function recoveryFile(configDirectory: string, sessionId: string): string | null {
  // Session ids are uuids; anything else could escape the directory.
  if (!/^[\w-]+$/.test(sessionId)) return null;
  return path.join(configDirectory, RECOVERY_DIRECTORY, `${sessionId}.json`);
}

/**
 * Save the pending recovery beside the transcripts (which survive a container
 * restart). Best effort: if the write fails, the in-memory copy still covers
 * the running container.
 */
export function saveRefusalRecovery(configDirectory: string, pending: PendingRefusalRecovery): void {
  const file = recoveryFile(configDirectory, pending.sessionId);
  if (!file) return;
  const temp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(temp, JSON.stringify(pending));
    fs.renameSync(temp, file);
  } catch {
    try {
      fs.rmSync(temp, { force: true });
    } catch {
      // Nothing more to do; the in-memory copy remains.
    }
  }
}

/** The saved recovery for this session, or null when there is none or it cannot be read. */
export function loadRefusalRecovery(configDirectory: string, sessionId: string): PendingRefusalRecovery | null {
  const file = recoveryFile(configDirectory, sessionId);
  if (!file) return null;
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PendingRefusalRecovery>;
    if (value.sessionId !== sessionId) return null;
    return {
      sessionId,
      refusedUserMessageUuid: typeof value.refusedUserMessageUuid === 'string' ? value.refusedUserMessageUuid : null,
      category: typeof value.category === 'string' ? value.category : null,
      historyRefused: value.historyRefused === true ? true : undefined,
      rewindAttempts: typeof value.rewindAttempts === 'number' ? value.rewindAttempts : undefined,
    };
  } catch {
    return null;
  }
}

/** Never throws: a stale marker only costs one more recovery. */
export function clearRefusalRecovery(configDirectory: string, sessionId: string): void {
  const file = recoveryFile(configDirectory, sessionId);
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Read-only or vanished directory: leave it.
  }
}
