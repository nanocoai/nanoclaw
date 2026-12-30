/**
 * A send_card card as plain text, for channels with no native cards (Proton
 * Mail). Parts are checked as the Chat SDK bridge checks them,
 * since anything in the container can write the row: an invalid card fails its
 * delivery rather than posting a gap. Tables come out as pipe tables, which mail
 * draws as real tables.
 */
import { cardProblems, isCardPart, isRecord, type CardPart } from './card-parts.js';

const SEPARATORS = { left: ':---', center: ':---:', right: '---:' } as Record<string, string>;

/** How a channel shows a table: `pipe` for mail, which draws it; `code` keeps columns aligned on a phone. */
export type CardTables = 'pipe' | 'code';

export interface CardTextOptions {
  tables?: CardTables;
  /** The channel shows parts well, so they stand in for a fallback that may only point at them. */
  partsOverFallback?: boolean;
}

const oneLine = (cell: string | number) => String(cell).replace(/[\r\n\u2028\u2029]+/g, ' ');

function pipeTable(headers: string[], rows: Array<Array<string | number>>, align: string[] = []): string {
  const row = (cells: Array<string | number>) =>
    `| ${cells.map((c) => oneLine(c).replace(/\|/g, '\\|')).join(' | ')} |`;
  return [row(headers), row(headers.map((_, i) => SEPARATORS[align[i]] ?? '---')), ...rows.map(row)].join('\n');
}

/** A code block, which a chat formatter leaves alone, so `2*3` stays `2*3`. */
function codeTable(headers: string[], rows: Array<Array<string | number>>): string {
  const lines = [headers, ...rows].map((cells) => cells.map((c) => oneLine(c).replace(/`/g, "'")));
  const widths = headers.map((_, i) => Math.max(...lines.map((cells) => cells[i].length)));
  const row = (cells: string[]) =>
    cells
      .map((c, i) => c.padEnd(widths[i]))
      .join('  ')
      .trimEnd();
  const rule = widths.map((w) => '-'.repeat(w)).join('  ');
  return ['```', row(lines[0]), rule, ...lines.slice(1).map(row), '```'].join('\n');
}

function withHeading(heading: unknown, text: string): string {
  return typeof heading === 'string' && heading.trim() ? `${heading.trim()}\n\n${text}` : text;
}

/** A part that passed cardProblems, as text; a Divider gives ''. */
function partText(part: CardPart, tables: CardTables): string {
  const table = (headers: string[], rows: Array<Array<string | number>>, align?: string[]) =>
    tables === 'code' ? codeTable(headers, rows) : pipeTable(headers, rows, align);
  const props = (isRecord(part.props) ? part.props : {}) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  switch (part.type) {
    case 'Text':
      return props.content.trim();
    case 'Fields':
      return (part.children as Array<{ props: { label: string; value: string | number } }>)
        .map((f) => `${f.props.label}: ${f.props.value}`)
        .join('\n');
    case 'Table':
      return withHeading(props.caption, table(props.headers, props.rows, props.align));
    case 'Chart': {
      const chart = props.chart;
      if (chart.type === 'pie') {
        const segments = chart.segments as Array<{ label: string; value: number }>;
        return withHeading(
          props.title,
          table(
            ['', 'Value'],
            segments.map((s) => [s.label, s.value]),
          ),
        );
      }
      const series = chart.series as Array<{ name: string; values: number[] }>;
      const rows = (chart.categories as string[]).map((c, i) => [c, ...series.map((s) => s.values[i])]);
      const heading = chart.yLabel ? `${props.title} (${chart.yLabel})` : props.title;
      return withHeading(heading, table([chart.xLabel ?? '', ...series.map((s) => s.name)], rows));
    }
    default:
      return '';
  }
}

function cardBody(card: Record<string, unknown>, children: unknown[], tables: CardTables): string[] {
  const parts: string[] = [];
  if (typeof card.title === 'string' && card.title.trim()) parts.push(card.title.trim());
  if (typeof card.description === 'string' && card.description.trim()) parts.push(card.description.trim());
  for (const child of children) {
    const text = isCardPart(child)
      ? partText(child, tables)
      : typeof child === 'string'
        ? child
        : isRecord(child) && child.text;
    if (typeof text === 'string' && text.trim()) parts.push(text.trim());
  }
  return parts;
}

/**
 * Whether the text holds this URL itself, not a longer one that starts with it.
 * What follows the URL up to a space is part of a longer URL, unless it is only
 * the punctuation that ends a sentence or closes a bracket around it. Nor does
 * it count inside another URL (`https://other.example/?next=https://…`).
 */
function mentionsUrl(text: string, url: string): boolean {
  for (let i = text.indexOf(url); i !== -1; i = text.indexOf(url, i + 1)) {
    const before = text.slice(Math.max(0, i - 2048), i).split(/[\s<>"()[\]]/);
    if (before[before.length - 1].includes('://')) continue;
    const rest = /^[^\s<>"]*/.exec(text.slice(i + url.length))![0];
    if (!rest.replace(/[.,;:!?)\]}'’”]+$/, '')) return true;
  }
  return false;
}

/**
 * The card as text, plus any link it leaves out. The agent's fallback text is
 * the plain version of the card (see send_card's instructions), so it wins,
 * unless the channel asks for parts over it and some part has something to show.
 */
export function renderCardText(
  card: Record<string, unknown>,
  fallbackText?: string,
  options: CardTextOptions = {},
): string {
  const problems = cardProblems(card);
  if (problems.length > 0) throw new Error(`send_card card refused: ${problems.join('; ')}`);

  const tables = options.tables ?? 'pipe';
  const children: unknown[] = Array.isArray(card.children) ? card.children : [];
  const fallback = (fallbackText ?? '').trim();
  const partsShow = children.some((child) => isCardPart(child) && partText(child, tables));
  const parts = fallback && !(options.partsOverFallback && partsShow) ? [fallback] : cardBody(card, children, tables);

  const links: string[] = [];
  for (const a of Array.isArray(card.actions) ? card.actions : []) {
    const { label, url } = (a ?? {}) as { label?: unknown; url?: unknown };
    if (typeof label !== 'string' || typeof url !== 'string' || !/^https?:\/\//i.test(url)) continue;
    if (!parts.some((p) => mentionsUrl(p, url))) links.push(`${label}: ${url}`);
  }
  if (links.length > 0) parts.push(links.join('\n'));
  return parts.join('\n\n');
}
