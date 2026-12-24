// The runner and host have separate runtimes and cannot import each other's helpers.

// Linux TZ is case-sensitive. Intl accepts wrong-case input and lists only one spelling of some zones.
const aliases = `UTC Etc/UTC GMT Etc/GMT
  US/Eastern US/Central US/Mountain US/Pacific US/Alaska US/Hawaii US/Arizona
  Canada/Eastern Canada/Central Canada/Mountain Canada/Pacific
  Europe/Kyiv Europe/Kiev Asia/Kolkata Asia/Calcutta Asia/Ho_Chi_Minh Asia/Saigon
  America/Argentina/Buenos_Aires America/Buenos_Aires America/Argentina/Cordoba America/Argentina/Jujuy
  America/Argentina/Catamarca America/Argentina/Mendoza America/Atikokan America/Nuuk
  America/Kentucky/Louisville America/Indiana/Indianapolis Africa/Asmara Atlantic/Faroe
  Asia/Kathmandu Asia/Yangon Pacific/Chuuk Pacific/Pohnpei Pacific/Kanton
  Africa/Asmera America/Catamarca America/Coral_Harbour America/Cordoba America/Godthab
  America/Indianapolis America/Jujuy America/Louisville America/Mendoza Asia/Katmandu Asia/Rangoon
  Atlantic/Faeroe Pacific/Enderbury Pacific/Ponape Pacific/Truk`;
const namedZones = new Set([...Intl.supportedValuesOf('timeZone'), ...aliases.split(/\s+/)]);
// Bun lists these named zones, while Node omits them.
for (let hour = 1; hour <= 14; hour++) {
  namedZones.add(`Etc/GMT-${hour}`);
  if (hour <= 12) namedZones.add(`Etc/GMT+${hour}`);
}

export function isIanaTimezone(value: unknown): value is string {
  return typeof value === 'string' && namedZones.has(value);
}

// Keep exact aliases intact. Older settings and tasks may have different casing or a numeric offset.
export function normalizeStoredTimezone(tz: unknown): string | undefined {
  if (typeof tz !== 'string' || !tz) return undefined;
  if (namedZones.has(tz)) return tz;
  try {
    return Intl.DateTimeFormat(undefined, { timeZone: tz }).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}

export function isValidTimezone(tz: string): boolean {
  return !!tz && normalizeStoredTimezone(tz) === tz;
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
  return (
    normalizeStoredTimezone(process.env.TZ) ??
    resolveTimezone(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
  );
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
  const timezone = stored ? normalizeStoredTimezone(tz) : isIanaTimezone(tz) ? tz : null;
  sessionTimezone = timezone ?? (source === 'unknown' ? 'UTC' : null);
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
