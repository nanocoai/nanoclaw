import { describe, expect, it } from 'vitest';

import { nextCronRun, validateRecurrence } from './create.js';
import { parseCronExpression } from './cron.js';

const REF = new Date('2026-06-01T00:00:00.000Z'); // Monday

function nextRuns(expr: string, count: number, tz = 'UTC', currentDate = REF): string[] {
  const it = parseCronExpression(expr, { tz, currentDate });
  return Array.from({ length: count }, () => it.next().toISOString()!);
}

describe('parseCronExpression', () => {
  it.each([
    ['0 9 * * 0,7', '0 9 * * 0'],
    ['0 9 * * 7,0', '0 9 * * 0'],
    ['0 9 * * 0-6,7', '0 9 * * 0,1,2,3,4,5,6'],
    ['0 9 * * 1-5,7,0', '0 9 * * 0,1,2,3,4,5'],
    ['0 9 * * SUN,0', '0 9 * * 0'],
    ['0 9 * * SUN,7', '0 9 * * 0'],
    ['0 9 * * sun,0', '0 9 * * 0'],
    ['0 9 * * 5-7,0', '0 9 * * 0,5,6'],
    ['0 9 * * SUN-TUE,7', '0 9 * * 0,1,2'],
    ['0 9 * * SUN-THU,7', '0 9 * * 0,1,2,3,4'],
    ['0 9 * * THU,0,7', '0 9 * * 0,4'],
    ['0 9 * * THUL,0,7', '0 9 * * 0,4L'],
    ['0 9 * * THU,/2', '0 9 * * 0,4'],
    ['0 9 * * 0/2,0', '0 9 * * 0,2,4,6'],
    ['0 9 * * 7/2,0', '0 9 * * 0'],
    ['0 9 * * SUNL,0L', '0 9 * * 0L'],
    ['0,*/15 * * * *', '*/15 * * * *'],
    ['0,15,30,45,0 * * * *', '0,15,30,45 * * * *'],
    ['0,0 * * * *', '0 * * * *'],
    ['0,5,10,0/5 * * * *', '*/5 * * * *'],
    ['0 0,*/6 * * *', '0 */6 * * *'],
    ['0 0-12,0 * * *', '0 0-12 * * *'],
    ['0 0,*/15 * * * *', '0 */15 * * * *'],
    ['0 9 1,1,L * *', '0 9 1,L * *'],
    ['/15 * * * *', '0 * * * *'],
    ['0 /6 * * *', '0 0 * * *'],
    ['0 9 * * /2', '0 9 * * 0'],
    ['/10 * * * * *', '0 * * * * *'],
    ['5,/15 * * * *', '0,5 * * * *'],
    ['  0   9   *   *   0,7  ', '0 9 * * 0'],
  ])('normalizes legacy %s to match %s', (legacy, canonical) => {
    for (const tz of ['UTC', 'America/New_York', 'Asia/Jerusalem', 'Asia/Tokyo']) {
      expect(nextRuns(legacy, 5, tz)).toEqual(nextRuns(canonical, 5, tz));
    }
  });

  it('preserves dayOfMonth + dayOfWeek OR semantics when deduplicating a full weekday list', () => {
    // `0 9 15 * 0-6,7` restricts both fields (matches 15th OR any weekday = daily),
    // whereas turning `0-6,7` into `*` would silently switch it to monthly on the 15th.
    expect(nextRuns('0 9 15 * 0-6,7', 3)).toEqual([
      '2026-06-01T09:00:00.000Z',
      '2026-06-02T09:00:00.000Z',
      '2026-06-03T09:00:00.000Z',
    ]);
  });

  it('leaves already-valid schedules untouched across timezones', () => {
    for (const expr of [
      '0 9 * * 0-7',
      '0 9 * * 5-7',
      '0 9 * * 1-5,7',
      '0 9 * * 5L',
      '0 9 * * 1#2',
      '@daily',
      '0 30 9 * * 1-5',
    ]) {
      expect(nextRuns(expr, 3, 'America/New_York')).toHaveLength(3);
    }
  });

  it.each([
    'not a cron',
    '60 * * * *',
    '0 24 * * *',
    '0 9 32 * *',
    '0 9 * 13 *',
    '0 9 * * 8',
    '0 9 * * 0,7,9',
    '0 9 * * 1,,2',
    '0 9 * * 5-2',
    '0 9 * * */0',
    '0 9 * * /0',
    '0 9 * * /abc',
    '0 9 * * L',
    '0 9 1,l * *',
    '0 9 * * 0l,7l',
    '0 9 * * SUNl,0L',
    '0 9 * * SUN6',
    '0 9 * * 1-5,foo',
    '0 9 * * 1#6',
    '0 9 /5 * *',
    '0 9 * /3 *',
    '* * * * * * *',
    `${' '.repeat(1100)}0 9 * * 0,7`,
    `${' '.repeat(1100)}0 9 * * SUN`,
    `0 9 ${'L,'.repeat(300)}L * *`,
    `0 9 * * ${'0L,'.repeat(300)}0L`,
    `${'0,'.repeat(600)}0 * * * *`,
  ])('still rejects genuinely invalid schedule: %s', (invalid) => {
    expect(() => parseCronExpression(invalid, { tz: 'UTC' })).toThrow();
  });

  it('keeps new schedule validation strict while nextCronRun still reads legacy schedules', () => {
    expect(() => validateRecurrence('/15 * * * *', 'UTC')).toThrow(/invalid --recurrence/);
    expect(() => validateRecurrence('0 9 * * 0,7', 'UTC')).toThrow(/invalid --recurrence/);
    expect(() => nextCronRun('/15 * * * *', 'UTC')).not.toThrow();
    expect(() => nextCronRun('0 9 * * 0,7', 'UTC')).not.toThrow();
  });
});
