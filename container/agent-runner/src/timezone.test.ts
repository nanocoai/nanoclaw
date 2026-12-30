import { describe, it, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';

import {
  formatLocalTime,
  getTimezone,
  getTimezoneSource,
  isIanaTimezone,
  isValidTimezone,
  parseZonedToUtc,
  resolveTimezone,
  setSessionTimezone,
  timezoneLinks,
} from './timezone.js';

it('switches the clock for the runner and its children, then restores the environment', () => {
  const previous = getTimezone();
  const source = getTimezoneSource();
  try {
    process.env.TZ = 'UTC';
    process.env.NANOCLAW_TIMEZONE_SOURCE = 'unknown';
    expect(getTimezone()).toBe('UTC');
    expect(getTimezoneSource()).toBe('unknown');
    for (const known of ['group', 'install'] as const) {
      setSessionTimezone('+02:00', known);
      expect(getTimezone()).toBe('+02:00');
      expect(getTimezoneSource()).toBe(known);
      expect(process.env.NANOCLAW_TIMEZONE_SOURCE).toBe(known);
      setSessionTimezone(null);
      expect(getTimezone()).toBe('UTC');
      expect(getTimezoneSource()).toBe('unknown');
    }
    setSessionTimezone('Asia/Tokyo', 'session');
    expect(getTimezone()).toBe('Asia/Tokyo');
    expect(getTimezoneSource()).toBe('session');
    expect(process.env.NANOCLAW_TIMEZONE_SOURCE).toBe('session');
    expect(new Date('2030-01-01T00:00:00Z').getHours()).toBe(9);
    expect(execFileSync('date', ['+%z'], { encoding: 'utf8' }).trim()).toBe('+0900');
    setSessionTimezone('Bad/Zone', 'unknown');
    expect(getTimezone()).toBe('UTC');
    expect(process.env.TZ).toBe('UTC');
    setSessionTimezone('Europe/Lisbon');
    expect(getTimezoneSource()).toBeNull();
    setSessionTimezone(null);
    expect(getTimezone()).toBe('UTC');
    expect(getTimezoneSource()).toBe('unknown');
    expect(process.env.NANOCLAW_TIMEZONE_SOURCE).toBe('unknown');
  } finally {
    setSessionTimezone(null);
    process.env.TZ = previous;
    if (source) process.env.NANOCLAW_TIMEZONE_SOURCE = source;
    else delete process.env.NANOCLAW_TIMEZONE_SOURCE;
  }
});

it('uses UTC for an unknown session and restores both parts of the original clock', () => {
  const previous = getTimezone();
  const source = getTimezoneSource();
  try {
    process.env.TZ = 'Asia/Tokyo';
    process.env.NANOCLAW_TIMEZONE_SOURCE = 'group';
    setSessionTimezone(null, 'unknown');
    expect(getTimezone()).toBe('UTC');
    expect(process.env.TZ).toBe('UTC');
    expect(getTimezoneSource()).toBe('unknown');
    setSessionTimezone('US/Pacific', 'session');
    expect(getTimezone()).toBe('US/Pacific');
    setSessionTimezone(null);
    expect(getTimezone()).toBe('Asia/Tokyo');
    expect(getTimezoneSource()).toBe('group');
    expect(process.env.NANOCLAW_TIMEZONE_SOURCE).toBe('group');
  } finally {
    setSessionTimezone(null);
    process.env.TZ = previous;
    if (source) process.env.NANOCLAW_TIMEZONE_SOURCE = source;
    else delete process.env.NANOCLAW_TIMEZONE_SOURCE;
  }
});

it('accepts stored offsets on startup and when reusing a runner, but rejects new offsets and wrong casing', () => {
  const previous = getTimezone();
  try {
    process.env.TZ = '+02:00';
    expect(getTimezone()).toBe('+02:00');
    expect(formatLocalTime('2030-01-01T12:00:00Z', getTimezone())).toContain('2:00');
    for (const tz of ['asia/jerusalem', 'America/New_york', 'asia/kolkata', 'us/pacific', 'europe/kyiv', '+03:00']) {
      expect(isIanaTimezone(tz)).toBe(false);
      setSessionTimezone(tz, 'session');
      expect(getTimezone()).toBe('+02:00');
    }
    setSessionTimezone('Asia/Kolkata', 'session');
    expect(getTimezone()).toBe('Asia/Kolkata');
    setSessionTimezone('Asia/Istanbul', 'session');
    expect(process.env.TZ).toBe('Europe/Istanbul');
    setSessionTimezone('+03:00', 'group');
    expect(getTimezone()).toBe('+03:00');
    expect(process.env.TZ).toBe('+03:00');
    expect(getTimezoneSource()).toBe('group');
    expect(formatLocalTime('2030-01-01T12:00:00Z', getTimezone())).toContain('3:00');
  } finally {
    setSessionTimezone(null);
    process.env.TZ = previous;
  }
});

it('moves the runner clock and its children to the right hour for every tzdata link', () => {
  const previous = getTimezone();
  const instants = ['2030-01-01T12:00:00Z', '2030-07-01T12:00:00Z'];
  try {
    for (const [link, current] of timezoneLinks) {
      setSessionTimezone('Asia/Tokyo', 'session');
      expect(new Date(instants[0]).getHours()).toBe(21);
      setSessionTimezone(link, 'session');
      expect(process.env.TZ).toBe(current);
      for (const utc of instants) {
        const local = new Date(utc).toLocaleString('en-US');
        expect(`${link} ${local}`).toBe(`${link} ${new Date(utc).toLocaleString('en-US', { timeZone: current })}`);
        expect(formatLocalTime(utc, link)).toBe(formatLocalTime(utc, current));
      }
    }
    for (const [link, hours] of [
      ['America/Argentina/ComodRivadavia', '9,9'],
      ['Eire', '12,13'],
      ['Asia/Istanbul', '15,15'],
      ['America/Montreal', '7,8'],
      ['Australia/Canberra', '23,22'],
      ['EST5EDT', '7,8'],
    ]) {
      setSessionTimezone('Asia/Tokyo', 'session');
      setSessionTimezone(link, 'session');
      expect(`${link} ${instants.map((utc) => new Date(utc).getHours())}`).toBe(`${link} ${hours}`);
      const script = `console.log(String(${JSON.stringify(instants)}.map((utc) => new Date(utc).getHours())))`;
      expect(`${link} ${execFileSync('node', ['-e', script], { encoding: 'utf8' }).trim()}`).toBe(`${link} ${hours}`);
    }
  } finally {
    setSessionTimezone(null);
    process.env.TZ = previous;
  }
});

// --- formatLocalTime ---

describe('formatLocalTime', () => {
  it('converts UTC to local time display', () => {
    // 2026-02-04T18:30:00Z in America/New_York (EST, UTC-5) = 1:30 PM
    const result = formatLocalTime('2026-02-04T18:30:00.000Z', 'America/New_York');
    expect(result).toContain('1:30');
    expect(result).toContain('PM');
    expect(result).toContain('Feb');
    expect(result).toContain('2026');
  });

  it('handles different timezones', () => {
    // Same UTC time should produce different local times
    const utc = '2026-06-15T12:00:00.000Z';
    const ny = formatLocalTime(utc, 'America/New_York');
    const tokyo = formatLocalTime(utc, 'Asia/Tokyo');
    // NY is UTC-4 in summer (EDT), Tokyo is UTC+9
    expect(ny).toContain('8:00');
    expect(tokyo).toContain('9:00');
  });

  it('does not throw on invalid timezone, falls back to UTC', () => {
    expect(() => formatLocalTime('2026-01-01T00:00:00.000Z', 'IST-2')).not.toThrow();
    const result = formatLocalTime('2026-01-01T12:00:00.000Z', 'IST-2');
    // Should format as UTC (noon UTC = 12:00 PM)
    expect(result).toContain('12:00');
    expect(result).toContain('PM');
  });
});

describe('isIanaTimezone', () => {
  it('accepts supported names and exact-case aliases', () => {
    const aliases = `UTC Etc/UTC GMT Etc/GMT Etc/GMT+12 Etc/GMT-14 America/Port-au-Prince
      US/Eastern US/Central US/Mountain US/Pacific US/Alaska US/Hawaii US/Arizona
      Europe/Kyiv Europe/Kiev Asia/Kolkata Asia/Calcutta Asia/Ho_Chi_Minh Asia/Saigon
      America/Argentina/Buenos_Aires America/Buenos_Aires Canada/Eastern Canada/Central Canada/Mountain Canada/Pacific
      Africa/Asmera America/Catamarca America/Coral_Harbour America/Cordoba America/Godthab
      America/Indianapolis America/Jujuy America/Louisville America/Mendoza Asia/Katmandu Asia/Rangoon
      Atlantic/Faeroe Pacific/Enderbury Pacific/Ponape Pacific/Truk
      Asia/Istanbul America/Montreal Canada/Atlantic Australia/Canberra Asia/Tel_Aviv Turkey GB-Eire EST5EDT`;
    expect(
      [...Intl.supportedValuesOf('timeZone'), ...aliases.split(/\s+/)].filter((tz) => !isIanaTimezone(tz)),
    ).toEqual([]);
  });

  it('rejects case changes and raw offsets for new clocks', () => {
    const invalid = `us/pacific Us/Pacific US/pacific gmt etc/utc ETC/UTC asia/kolkata europe/kyiv
      America/New_york America/Argentina/buenos_aires america/new_york asia/istanbul Asia/istanbul
      canada/atlantic australia/canberra asia/tel_aviv turkey +02:00 -05:00 UTC+2 ../etc/passwd Foo/Bar Factory`;
    expect(['', ...invalid.split(/\s+/)].filter(isIanaTimezone)).toEqual([]);
  });

  it('repairs saved names and keeps offsets on read', () => {
    expect(resolveTimezone('america/new_york')).toBe('America/New_York');
    expect(['Asia/Kolkata', 'Asia/Calcutta']).toContain(resolveTimezone('asia/kolkata'));
    expect(['US/Pacific', 'America/Los_Angeles']).toContain(resolveTimezone('us/pacific'));
    expect(resolveTimezone('+02:00')).toBe('+02:00');
  });
});

describe('isValidTimezone', () => {
  it('accepts valid IANA identifiers', () => {
    expect(isValidTimezone('America/New_York')).toBe(true);
    expect(isValidTimezone('UTC')).toBe(true);
    expect(isValidTimezone('Asia/Tokyo')).toBe(true);
    expect(isValidTimezone('Asia/Jerusalem')).toBe(true);
    expect(isValidTimezone('Asia/Istanbul')).toBe(true);
  });

  it('rejects invalid timezone strings', () => {
    expect(isValidTimezone('IST-2')).toBe(false);
    expect(isValidTimezone('XYZ+3')).toBe(false);
  });

  it('rejects empty and garbage strings', () => {
    expect(isValidTimezone('')).toBe(false);
    expect(isValidTimezone('NotATimezone')).toBe(false);
  });
});

describe('resolveTimezone', () => {
  it('returns the timezone if valid', () => {
    expect(resolveTimezone('America/New_York')).toBe('America/New_York');
  });

  it('falls back to UTC for invalid timezone', () => {
    expect(resolveTimezone('IST-2')).toBe('UTC');
    expect(resolveTimezone('')).toBe('UTC');
  });
});

describe('parseZonedToUtc', () => {
  it('passes strings with Z suffix through unchanged', () => {
    const d = parseZonedToUtc('2026-01-15T09:00:00Z', 'America/New_York');
    expect(d.toISOString()).toBe('2026-01-15T09:00:00.000Z');
  });

  it('passes strings with numeric offset through unchanged', () => {
    const d = parseZonedToUtc('2026-01-15T09:00:00+02:00', 'America/New_York');
    expect(d.toISOString()).toBe('2026-01-15T07:00:00.000Z');
  });

  it('interprets naive ISO as wall-clock in the given timezone', () => {
    // 09:00 naive in NY in January = 09:00 EST = 14:00 UTC
    const d = parseZonedToUtc('2026-01-15T09:00:00', 'America/New_York');
    expect(d.toISOString()).toBe('2026-01-15T14:00:00.000Z');
  });

  it('handles a different positive-offset zone', () => {
    // 09:00 naive in Tokyo (UTC+9) = 00:00 UTC
    const d = parseZonedToUtc('2026-06-15T09:00:00', 'Asia/Tokyo');
    expect(d.toISOString()).toBe('2026-06-15T00:00:00.000Z');
  });

  it('treats invalid timezone as UTC', () => {
    const d = parseZonedToUtc('2026-01-15T09:00:00', 'NotATimezone');
    expect(d.toISOString()).toBe('2026-01-15T09:00:00.000Z');
  });
});
