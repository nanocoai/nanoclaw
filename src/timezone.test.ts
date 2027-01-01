import fs from 'fs';

import { describe, it, expect } from 'vitest';

import {
  formatLocalTime,
  isIanaTimezone,
  isSameTimezone,
  isValidTimezone,
  parseZonedToUtc,
  resolveTimezone,
  timezoneLinks,
} from './timezone.js';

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

  it('replaces every tzdata link with a current name that keeps the same clock', () => {
    expect(timezoneLinks.size).toBe(119);
    for (const [link, current] of timezoneLinks) {
      expect(isIanaTimezone(link)).toBe(true);
      expect(resolveTimezone(link)).toBe(current);
      expect(resolveTimezone(current)).toBe(current);
      for (const utc of ['2030-01-01T12:00:00Z', '2030-07-01T12:00:00Z']) {
        const local = (timeZone: string) => new Date(utc).toLocaleString('en-US', { timeZone });
        expect(`${link} ${local(current)}`).toBe(`${link} ${local(link)}`);
      }
    }
  });

  it('uses the same names and rules as the agent-runner copy', () => {
    const rules = (file: string) =>
      fs.readFileSync(file, 'utf8').match(/^const aliases[\s\S]*?(?=^export function isValidTimezone)/m)![0];
    expect(rules('container/agent-runner/src/timezone.ts')).toBe(rules('src/timezone.ts'));
  });
});

describe('isSameTimezone', () => {
  it('matches every name of one zone and tells different zones apart', () => {
    for (const names of [
      ['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT', 'Etc/GMT0', 'Zulu'],
      ['America/Indiana/Indianapolis', 'America/Indianapolis', 'America/Fort_Wayne', 'US/East-Indiana'],
      ['America/New_York', 'US/Eastern', 'EST5EDT', 'america/new_york'],
      ['Asia/Kolkata', 'Asia/Calcutta'],
      ...timezoneLinks,
    ]) {
      expect(names.filter((name) => !isSameTimezone(name, names[0]))).toEqual([]);
    }
    expect(isSameTimezone('America/New_York', 'America/Toronto')).toBe(false);
    expect(isSameTimezone('America/New_York', 'America/Indiana/Indianapolis')).toBe(false);
    expect(isSameTimezone('UTC', 'Europe/London')).toBe(false);
    expect(isSameTimezone('+02:00', '+03:00')).toBe(false);
  });
});

describe('isValidTimezone', () => {
  it('rejects case changes but accepts aliases and stored offsets', () => {
    expect(isValidTimezone('asia/jerusalem')).toBe(false);
    expect(isValidTimezone('America/New_york')).toBe(false);
    expect(isValidTimezone('Asia/Kolkata')).toBe(true);
    expect(isValidTimezone('US/Pacific')).toBe(true);
    expect(isValidTimezone('+02:00')).toBe(true);
  });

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
  it('repairs saved casing while preserving correctly spelled aliases', () => {
    expect(resolveTimezone('America/New_york')).toBe('America/New_York');
    expect(resolveTimezone('US/Pacific')).toBe('US/Pacific');
  });

  it('returns the timezone if valid', () => {
    expect(resolveTimezone('America/New_York')).toBe('America/New_York');
  });

  it('falls back to UTC for invalid timezone', () => {
    expect(resolveTimezone('IST-2')).toBe('UTC');
    expect(resolveTimezone('')).toBe('UTC');
  });
});

describe('parseZonedToUtc', () => {
  const iso = (s: string, tz: string): string => parseZonedToUtc(s, tz).toISOString();

  it('reads a naive timestamp as wall-clock in a fixed-offset zone', () => {
    expect(iso('2026-06-20T09:00:00', 'Asia/Tokyo')).toBe('2026-06-20T00:00:00.000Z'); // UTC+9
  });

  it('applies the correct seasonal offset (DST honored)', () => {
    // Same wall-clock time, different UTC offset by season — proves the offset
    // is computed against the zone's rules, not a fixed guess.
    expect(iso('2026-07-01T12:00:00', 'America/New_York')).toBe('2026-07-01T16:00:00.000Z'); // EDT -4
    expect(iso('2026-01-01T12:00:00', 'America/New_York')).toBe('2026-01-01T17:00:00.000Z'); // EST -5
  });

  it.each([
    ['America/New_York', '2027-03-14T03:30:00', '2027-03-14T07:30:00.000Z'],
    ['America/New_York', '2027-11-07T02:30:00', '2027-11-07T07:30:00.000Z'],
    ['Europe/Berlin', '2027-03-28T01:30:00', '2027-03-28T00:30:00.000Z'],
  ])('uses the offset at the scheduled instant in %s for %s', (tz, input, expected) => {
    expect(iso(input, tz)).toBe(expected);
  });

  it('preserves milliseconds without rolling into the next day', () => {
    expect(iso('2027-06-01T23:59:59.500', 'UTC')).toBe('2027-06-01T23:59:59.500Z');
    expect(iso('2027-03-14T09:00:00.750', 'Asia/Shanghai')).toBe('2027-03-14T01:00:00.750Z');
  });

  it('keeps the existing choice for skipped and repeated local times', () => {
    expect(iso('2027-03-14T02:30:00', 'America/New_York')).toBe('2027-03-14T07:30:00.000Z');
    expect(iso('2027-11-07T01:30:00', 'America/New_York')).toBe('2027-11-07T05:30:00.000Z');
  });

  it('passes a trailing-Z timestamp through unchanged', () => {
    expect(iso('2026-06-20T09:00:00Z', 'Asia/Tokyo')).toBe('2026-06-20T09:00:00.000Z');
  });

  it('passes an explicit offset through', () => {
    expect(iso('2026-06-20T09:00:00+02:00', 'Asia/Tokyo')).toBe('2026-06-20T07:00:00.000Z');
  });

  it('falls back to UTC for an invalid zone', () => {
    expect(iso('2026-06-20T09:00:00', 'Not/AZone')).toBe('2026-06-20T09:00:00.000Z');
  });
});
