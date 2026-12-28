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
// The remaining tzdata links and their current names. Some runtimes cannot use the old spelling as a clock.
export const timezoneLinks = new Map(
  `Africa/Timbuktu=Africa/Bamako America/Argentina/ComodRivadavia=America/Argentina/Catamarca America/Atka=America/Adak
  America/Ensenada=America/Tijuana America/Fort_Wayne=America/Indiana/Indianapolis
  America/Knox_IN=America/Indiana/Knox America/Montreal=America/Toronto America/Nipigon=America/Toronto
  America/Pangnirtung=America/Iqaluit America/Porto_Acre=America/Rio_Branco America/Rainy_River=America/Winnipeg
  America/Rosario=America/Argentina/Cordoba America/Santa_Isabel=America/Tijuana America/Shiprock=America/Denver
  America/Thunder_Bay=America/Toronto America/Virgin=America/St_Thomas America/Yellowknife=America/Edmonton
  Antarctica/South_Pole=Antarctica/McMurdo Asia/Ashkhabad=Asia/Ashgabat Asia/Choibalsan=Asia/Ulaanbaatar
  Asia/Chongqing=Asia/Shanghai Asia/Chungking=Asia/Shanghai Asia/Dacca=Asia/Dhaka Asia/Harbin=Asia/Shanghai
  Asia/Istanbul=Europe/Istanbul Asia/Kashgar=Asia/Urumqi Asia/Macao=Asia/Macau Asia/Tel_Aviv=Asia/Jerusalem
  Asia/Thimbu=Asia/Thimphu Asia/Ujung_Pandang=Asia/Makassar Asia/Ulan_Bator=Asia/Ulaanbaatar
  Atlantic/Jan_Mayen=Arctic/Longyearbyen Australia/ACT=Australia/Sydney Australia/Canberra=Australia/Sydney
  Australia/Currie=Australia/Hobart Australia/LHI=Australia/Lord_Howe Australia/NSW=Australia/Sydney
  Australia/North=Australia/Darwin Australia/Queensland=Australia/Brisbane Australia/South=Australia/Adelaide
  Australia/Tasmania=Australia/Hobart Australia/Victoria=Australia/Melbourne Australia/West=Australia/Perth
  Australia/Yancowinna=Australia/Broken_Hill Brazil/Acre=America/Rio_Branco Brazil/DeNoronha=America/Noronha
  Brazil/East=America/Sao_Paulo Brazil/West=America/Manaus CET=Europe/Brussels CST6CDT=America/Chicago
  Canada/Atlantic=America/Halifax Canada/Newfoundland=America/St_Johns Canada/Saskatchewan=America/Regina
  Canada/Yukon=America/Whitehorse Chile/Continental=America/Santiago Chile/EasterIsland=Pacific/Easter
  Cuba=America/Havana EET=Europe/Athens EST=America/Panama EST5EDT=America/New_York Egypt=Africa/Cairo
  Eire=Europe/Dublin Etc/GMT+0=UTC Etc/GMT-0=UTC Etc/GMT0=UTC Etc/Greenwich=UTC Etc/UCT=UTC Etc/Universal=UTC
  Etc/Zulu=UTC Europe/Belfast=Europe/London Europe/Nicosia=Asia/Nicosia Europe/Tiraspol=Europe/Chisinau
  Europe/Uzhgorod=Europe/Kyiv Europe/Zaporozhye=Europe/Kyiv GB=Europe/London GB-Eire=Europe/London GMT+0=UTC GMT-0=UTC
  GMT0=UTC Greenwich=UTC HST=Pacific/Honolulu Hongkong=Asia/Hong_Kong Iceland=Atlantic/Reykjavik Iran=Asia/Tehran
  Israel=Asia/Jerusalem Jamaica=America/Jamaica Japan=Asia/Tokyo Kwajalein=Pacific/Kwajalein Libya=Africa/Tripoli
  MET=Europe/Brussels MST=America/Phoenix MST7MDT=America/Denver Mexico/BajaNorte=America/Tijuana
  Mexico/BajaSur=America/Mazatlan Mexico/General=America/Mexico_City NZ=Pacific/Auckland NZ-CHAT=Pacific/Chatham
  Navajo=America/Denver PRC=Asia/Shanghai PST8PDT=America/Los_Angeles Pacific/Johnston=Pacific/Honolulu
  Pacific/Samoa=Pacific/Pago_Pago Pacific/Yap=Pacific/Chuuk Poland=Europe/Warsaw Portugal=Europe/Lisbon
  ROC=Asia/Taipei ROK=Asia/Seoul Singapore=Asia/Singapore Turkey=Europe/Istanbul UCT=UTC US/Aleutian=America/Adak
  US/East-Indiana=America/Indiana/Indianapolis US/Indiana-Starke=America/Indiana/Knox US/Michigan=America/Detroit
  US/Samoa=Pacific/Pago_Pago Universal=UTC W-SU=Europe/Moscow WET=Europe/Lisbon Zulu=UTC`
    .split(/\s+/)
    .map((pair) => pair.split('=') as [string, string]),
);

export function isIanaTimezone(value: unknown): value is string {
  return typeof value === 'string' && (namedZones.has(value) || timezoneLinks.has(value));
}

// Replace tzdata links and keep other exact aliases. Older settings and tasks may have different casing or an offset.
export function normalizeStoredTimezone(tz: unknown): string | undefined {
  if (typeof tz !== 'string' || !tz) return undefined;
  const current = timezoneLinks.get(tz);
  if (current) return current;
  if (namedZones.has(tz)) return tz;
  try {
    const name = Intl.DateTimeFormat(undefined, { timeZone: tz }).resolvedOptions().timeZone;
    return timezoneLinks.get(name) ?? name;
  } catch {
    return undefined;
  }
}

export function isValidTimezone(tz: string): boolean {
  return isIanaTimezone(tz) || (!!tz && normalizeStoredTimezone(tz) === tz);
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
  const timezone = stored || isIanaTimezone(tz) ? normalizeStoredTimezone(tz) : null;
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
