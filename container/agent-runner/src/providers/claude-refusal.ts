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
 */
import fs from 'node:fs';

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
}

/** How the next query should start after a refusal. */
export type RefusalResume = { kind: 'rewind'; resumeSessionAt: string } | { kind: 'fresh'; reason: string };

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
  if (!pending.refusedUserMessageUuid) return { kind: 'fresh', reason: 'refused message not identified' };
  if (!transcriptPath) return { kind: 'fresh', reason: 'transcript not found' };
  const at = findRewindPoint(transcriptPath, pending.refusedUserMessageUuid);
  return at ? { kind: 'rewind', resumeSessionAt: at } : { kind: 'fresh', reason: 'no entry before the refused turn' };
}
