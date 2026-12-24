import { CronExpressionParser, type CronExpression, type CronExpressionOptions } from 'cron-parser';

const MAX_EXPRESSION_LENGTH = 1024;
const MAX_FIELD_VALUES = 256;

interface FieldSpec {
  min: number;
  max: number;
  aliases?: Record<string, number>;
  isDow?: boolean;
  allowL?: boolean;
}

const MONTHS: Record<string, number> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};
const DAYS_OF_WEEK: Record<string, number> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

const FIELDS: readonly FieldSpec[] = [
  { min: 0, max: 59 },
  { min: 0, max: 59 },
  { min: 0, max: 23 },
  { min: 1, max: 31, allowL: true },
  { min: 1, max: 12, aliases: MONTHS },
  { min: 0, max: 7, aliases: DAYS_OF_WEEK, isDow: true, allowL: true },
];

function replaceAliases(raw: string, spec: FieldSpec): string | null {
  let valid = true;
  const out = raw.replace(/[a-z]+/gi, (match, offset: number) => {
    if (match === 'H' || (match === 'L' && spec.allowL)) return match;
    const prev = offset > 0 ? raw.charAt(offset - 1) : '';
    const next = raw.charAt(offset + match.length);
    if (!spec.aliases || /[\d/]/.test(prev) || /\d/.test(next)) {
      valid = false;
      return match;
    }
    const dowL = spec.isDow && spec.allowL && match.length === 4 && match.endsWith('L');
    const key = (dowL ? match.slice(0, 3) : match).toLowerCase();
    const replacer = match.length === 3 || dowL ? spec.aliases[key] : undefined;
    if (replacer === undefined) {
      valid = false;
      return match;
    }
    return dowL ? `${replacer}L` : String(replacer);
  });
  return valid ? out : null;
}

function normalizeField(raw: string, spec: FieldSpec): string | null {
  if (raw === '*' || raw === '?' || raw.includes('#')) return raw;

  const replaced = replaceAliases(raw, spec);
  if (replaced === null) return null;
  if (replaced.includes('H')) return raw;

  const atoms = replaced.split(',');
  if (atoms.some((a) => a.length === 0)) return null;

  const rewritten = atoms.map((atom) => (spec.min === 0 && /^\/\d+$/.test(atom) ? `*${atom}` : atom));
  if (rewritten.length === 1) return rewritten[0] === atoms[0] ? raw : rewritten[0];

  const nums = new Set<number>();
  const specials = new Set<string>();
  let expanded = 0;

  for (const atom of rewritten) {
    if (spec.allowL && !spec.isDow && atom === 'L') {
      if (++expanded > MAX_FIELD_VALUES) return null;
      specials.add('L');
      continue;
    }
    if (spec.isDow && spec.allowL && /^[0-7]L$/.test(atom)) {
      if (++expanded > MAX_FIELD_VALUES) return null;
      specials.add(`${Number(atom.slice(0, -1)) % 7}L`);
      continue;
    }

    const slash = atom.split('/');
    if (slash.length > 2) return null;
    const base = slash[0];
    let step = 1;
    if (slash.length === 2) {
      if (!/^\d+$/.test(slash[1])) return null;
      step = Number(slash[1]);
      if (step <= 0) return null;
    }

    let start: number;
    let end: number;
    if (base === '*' || base === '?') {
      start = spec.min;
      end = spec.max;
    } else if (/^\d+-\d+$/.test(base)) {
      const [lo, hi] = base.split('-').map(Number);
      if (lo < spec.min || hi > spec.max || lo > hi) return null;
      start = lo;
      end = hi;
    } else if (/^\d+$/.test(base)) {
      start = Number(base);
      if (start < spec.min || start > spec.max) return null;
      end = slash.length === 2 ? spec.max : start;
    } else {
      return null;
    }

    for (let v = start; v <= end; v += step) {
      if (++expanded > MAX_FIELD_VALUES) return null;
      nums.add(spec.isDow ? v % 7 : v);
    }
  }

  return [...[...nums].sort((a, b) => a - b).map(String), ...specials].join(',');
}

function normalizeLegacyCron(expression: string): string | null {
  if (expression.length > MAX_EXPRESSION_LENGTH) return null;
  const trimmed = expression.trim();
  if (!trimmed || trimmed.startsWith('@')) return null;

  const parts = trimmed.split(/\s+/);
  if (parts.length < 1 || parts.length > FIELDS.length) return null;

  const offset = FIELDS.length - parts.length;
  const normalized: string[] = [];
  let changed = false;

  for (let i = 0; i < parts.length; i++) {
    const next = normalizeField(parts[i], FIELDS[offset + i]);
    if (next === null) return null;
    if (next !== parts[i]) changed = true;
    normalized.push(next);
  }

  return changed ? normalized.join(' ') : null;
}

// Parse a cron expression with `cron-parser`, falling back only on error to
// normalize forms that older schedules may contain:
// - duplicate values in a field (e.g. `0,7`, `SUN,0`, `0,*/15`, `0,15,30,45,0`),
//   which `cron-parser` 5.5.0 accepted when `0` was duplicated
// - missing wildcard before a step on zero-based fields (e.g. `/15` -> `*/15`,
//   interpreting the intended step rather than `5.5.0`'s broken `0`-only parse)
//
// Valid expressions return directly from `CronExpressionParser.parse` untouched.
export function parseCronExpression(expression: string, options?: CronExpressionOptions): CronExpression {
  try {
    return CronExpressionParser.parse(expression, options);
  } catch (err) {
    const normalized = normalizeLegacyCron(expression);
    if (normalized === null || normalized === expression) throw err;
    return CronExpressionParser.parse(normalized, options);
  }
}
