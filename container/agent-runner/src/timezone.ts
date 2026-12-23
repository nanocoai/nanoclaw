// The runner and host have separate runtimes and cannot import each other's helpers.

const lowercaseSegment = /(^|\/)[a-z]/;

// Repair case on read without renaming correctly spelled aliases like US/Pacific.
function normalizeStoredTimezone(tz: string | null | undefined): string | undefined {
  if (!tz) return undefined;
  try {
    const resolved = Intl.DateTimeFormat(undefined, { timeZone: tz }).resolvedOptions().timeZone;
    return lowercaseSegment.test(tz) || resolved.toLowerCase() === tz.toLowerCase() ? resolved : tz;
  } catch {
    return undefined;
  }
}

// Linux TZ is case-sensitive. Intl may resolve a lowercase alias to a different name.
export function isValidTimezone(tz: string): boolean {
  return !lowercaseSegment.test(tz) && normalizeStoredTimezone(tz) === tz;
}

// Existing groups can use numeric offsets. New task and session zones must be named.
export function isIanaTimezone(value: unknown): value is string {
  return typeof value === 'string' && !/^[+-]/.test(value) && isValidTimezone(value);
}

export function resolveTimezone(tz: string): string {
  return normalizeStoredTimezone(tz) ?? 'UTC';
}

/**
 * Convert a UTC ISO timestamp to a localized display string.
 * Uses the Intl API (no external dependencies).
 * Falls back to UTC if the timezone is invalid.
 */
export function formatLocalTime(utcIso: string, timezone: string): string {
  const date = new Date(utcIso);
  return date.toLocaleString('en-US', {
    timeZone: resolveTimezone(timezone),
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
  });
}

/**
 * Compact sortable local stamp for log lines: "YYYY-MM-DD HH:mm" in `timezone`.
 * (sv-SE is the one locale whose default rendering is this exact shape.)
 */
export function formatLocalStamp(date: Date, timezone: string): string {
  return date.toLocaleString('sv-SE', {
    timeZone: resolveTimezone(timezone),
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function resolveContainerTimezone(): string {
  return normalizeStoredTimezone(process.env.TZ) ?? resolveTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
}

// Startup snapshot for older callers. A reused runner can change zones between sessions.
export const TIMEZONE = resolveContainerTimezone();

let sessionTimezone: string | null = null;
let sessionSource: string | null = null;
let baseline: { timezone: string; source: string | null } | undefined;

export function getTimezone(): string {
  return sessionTimezone ?? resolveContainerTimezone();
}

export function getTimezoneSource(): string | null {
  return sessionSource ?? (process.env.NANOCLAW_TIMEZONE_SOURCE || null);
}

export function setSessionTimezone(tz: string | null, source?: string | null): void {
  baseline ??= { timezone: getTimezone(), source: getTimezoneSource() };
  const stored = source === 'group' || source === 'install';
  const valid = stored ? tz && isValidTimezone(tz) : isIanaTimezone(tz);
  sessionTimezone = valid ? tz : source === 'unknown' ? 'UTC' : null;
  sessionSource = sessionTimezone ? source || null : null;
  // Restore the effective clock on reset. Deleting TZ can change the runtime default.
  process.env.TZ = sessionTimezone ?? baseline.timezone;
  const activeSource = sessionTimezone ? sessionSource : baseline.source;
  if (activeSource) process.env.NANOCLAW_TIMEZONE_SOURCE = activeSource;
  else delete process.env.NANOCLAW_TIMEZONE_SOURCE;
  if (!sessionTimezone) baseline = undefined;
}

/**
 * Interpret a naive ISO-like timestamp (no trailing `Z`, no offset) as wall-clock
 * time in `tz` and return the corresponding UTC Date. Strings that already carry
 * offset info (`Z` or `±HH:MM`) are passed through to the Date constructor
 * unchanged.
 *
 * Algorithm: treat the naive string as UTC, ask Intl.DateTimeFormat what that
 * UTC instant is called in `tz`, then invert the offset. Near DST boundaries
 * this can be off by an hour for ~1h of wall-clock time per year; acceptable
 * for scheduling where the agent normally picks round-hour targets.
 */
export function parseZonedToUtc(input: string, tz: string): Date {
  const hasOffset = /Z$|[+-]\d{2}:?\d{2}$/.test(input.trim());
  if (hasOffset) return new Date(input);

  const zone = resolveTimezone(tz);
  const asIfUtc = new Date(input + 'Z');
  if (Number.isNaN(asIfUtc.getTime())) return asIfUtc;

  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt
      .formatToParts(asIfUtc)
      .filter((p) => p.type !== 'literal')
      .map((p) => [p.type, p.value]),
  );
  const hour = parts.hour === '24' ? '00' : parts.hour;
  const zonedAsUtcMs = Date.UTC(
    Number(parts.year),
    Number(parts.month) - 1,
    Number(parts.day),
    Number(hour),
    Number(parts.minute),
    Number(parts.second),
  );
  const offsetMs = zonedAsUtcMs - asIfUtc.getTime();
  return new Date(asIfUtc.getTime() - offsetMs);
}
