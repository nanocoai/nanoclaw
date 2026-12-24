import { normalizeStoredTimezone } from '../../timezone.js';

export interface TaskContent {
  prompt: string;
  script: string | null;
  scheduleTimezone?: string | null;
  originSessionId: string | null;
  /** The thread the task was asked from; its replies to that chat go back there. */
  originThreadId: string | null;
  /** The chat the task was asked from, kept so the thread still applies after that session is gone. */
  originMessagingGroupId: string | null;
}

/** Decode the storage-neutral task content envelope. */
export function parseTaskContent(raw: string): TaskContent {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const scheduleTimezone = normalizeStoredTimezone(parsed.scheduleTimezone);
    return {
      prompt: typeof parsed.prompt === 'string' ? parsed.prompt : '',
      script: typeof parsed.script === 'string' ? parsed.script : null,
      ...(scheduleTimezone && { scheduleTimezone }),
      originSessionId: typeof parsed.originSessionId === 'string' ? parsed.originSessionId : null,
      originThreadId: typeof parsed.originThreadId === 'string' ? parsed.originThreadId : null,
      originMessagingGroupId: typeof parsed.originMessagingGroupId === 'string' ? parsed.originMessagingGroupId : null,
    };
    // eslint-disable-next-line no-catch-all/no-catch-all -- LEGACY-COMPAT(v1-tasks): plain-string content predating the JSON envelope
  } catch {
    return { prompt: raw, script: null, originSessionId: null, originThreadId: null, originMessagingGroupId: null };
  }
}
