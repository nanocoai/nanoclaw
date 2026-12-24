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

/**
 * Return the given timezone if valid IANA, otherwise fall back to UTC.
 */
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

export function hasExplicitOffset(input: string): boolean {
  return /Z$|[+-]\d{2}:?\d{2}$/.test(input.trim());
}

/**
 * Interpret a naive ISO-like timestamp (no trailing `Z`, no offset) as wall-clock
 * time in `tz` and return the corresponding UTC Date. Strings that already carry
 * offset info (`Z` or `+-HH:MM`) are passed through to the Date constructor.
 */
export function parseZonedToUtc(input: string, tz: string): Date {
  if (hasExplicitOffset(input)) return new Date(input);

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
  const offset = offsetAt(fmt, asIfUtc);
  const candidate = new Date(asIfUtc.getTime() - offset);
  const actualOffset = offsetAt(fmt, candidate);
  if (actualOffset === offset) return candidate;

  // A clock change can separate the UTC guess from the scheduled instant.
  // In a skipped hour neither offset fits, so keep the original choice.
  const adjusted = new Date(asIfUtc.getTime() - actualOffset);
  return offsetAt(fmt, adjusted) === actualOffset ? adjusted : candidate;
}

function offsetAt(fmt: Intl.DateTimeFormat, instant: Date): number {
  const parts = Object.fromEntries(
    fmt
      .formatToParts(instant)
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
    instant.getUTCMilliseconds(),
  );
  return zonedAsUtcMs - instant.getTime();
}
