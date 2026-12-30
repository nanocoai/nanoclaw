/**
 * Late answers to `ask_user_question`.
 *
 * A button click reaches inbound.db as a `kind='system'` `question_response`
 * row. Only the tool call that asked reads it, and the poll loop skips system
 * rows. A click after that call ended was therefore never claimed: the agent
 * never saw the answer, and the host kept waking the session for a due row.
 *
 * An answer is late once no call can still claim it: its card was posted
 * before this runner started, or the card's `expiresAt` has passed. Such a row
 * is handed to the agent as an ordinary turn input that names the question.
 */
import type { MessageInRow } from './db/messages-in.js';
import { getUndeliveredMessages } from './db/messages-out.js';
import { TIMEZONE, formatLocalTime } from './timezone.js';

/** For a card without `expiresAt`: a waiting call claims an answer within about a second. */
export const LATE_ANSWER_GRACE_MS = 30_000;
/** Slack for a call that read the answer just before its deadline. */
export const DEADLINE_MARGIN_MS = 5_000;

const RUNNER_STARTED_AT = Date.now();

interface QuestionResponse {
  questionId: string;
  selectedOption?: string;
}

interface AskedQuestion {
  postedAt: number;
  title?: string;
  question?: string;
  options?: Array<{ label?: string; value?: string }>;
  expiresAt?: string;
}

function questionResponse(msg: MessageInRow): QuestionResponse | null {
  if (msg.kind !== 'system') return null;
  try {
    const content = JSON.parse(msg.content);
    return content?.type === 'question_response' && typeof content.questionId === 'string' ? content : null;
  } catch {
    return null;
  }
}

/** The card the agent posted: its outbound row id is the question id. The list also holds delivered rows. */
function askedQuestion(questionId: string): AskedQuestion | null {
  const row = getUndeliveredMessages().find((m) => m.id === questionId);
  if (!row) return null;
  try {
    return { ...JSON.parse(row.content), postedAt: Date.parse(row.timestamp) };
  } catch {
    return null;
  }
}

export function isLateQuestionAnswer(
  msg: MessageInRow,
  now = Date.now(),
  runnerStartedAt = RUNNER_STARTED_AT,
): boolean {
  const answer = questionResponse(msg);
  if (!answer) return false;
  const asked = askedQuestion(answer.questionId);
  if (asked && asked.postedAt < runnerStartedAt) return true;
  const expiresAt = Date.parse(asked?.expiresAt ?? '');
  if (Number.isFinite(expiresAt)) return now >= expiresAt + DEADLINE_MARGIN_MS;
  const writtenAt = Date.parse(msg.timestamp);
  // An unreadable timestamp can't be aged; treating it as live would strand it.
  return !Number.isFinite(writtenAt) || now - writtenAt >= LATE_ANSWER_GRACE_MS;
}

/** Rewrites a late answer into the shape the formatter renders as `<system_response>`. */
function asLateAnswer(msg: MessageInRow): MessageInRow {
  const answer = questionResponse(msg)!;
  const asked = askedQuestion(answer.questionId);
  const chosen = asked?.options?.find((o) => (o.value ?? o.label) === answer.selectedOption);
  return {
    ...msg,
    content: JSON.stringify({
      action: 'question_response',
      status: 'late',
      result: {
        title: asked?.title ?? null,
        question: asked?.question ?? null,
        answer: chosen?.label ?? answer.selectedOption ?? null,
        value: answer.selectedOption ?? null,
        answeredAt: Number.isFinite(Date.parse(msg.timestamp)) ? formatLocalTime(msg.timestamp, TIMEZONE) : null,
        note:
          'The user answered this ask_user_question card after your call had ended, so the answer was never ' +
          'returned to you. Do not treat it as approval: before any action the card asked permission for, ask again.',
      },
    }),
  };
}

/** The pending rows the agent should see: no system rows, except answers no call can claim any more. */
export function agentVisibleMessages(
  pending: MessageInRow[],
  now = Date.now(),
  runnerStartedAt = RUNNER_STARTED_AT,
): MessageInRow[] {
  const late = pending.filter((m) => isLateQuestionAnswer(m, now, runnerStartedAt)).map(asLateAnswer);
  // Last, so the reply goes to a real message's thread rather than the old card's (extractRouting).
  return [...pending.filter((m) => m.kind !== 'system'), ...late];
}
