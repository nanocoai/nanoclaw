import { describe, expect, it } from 'vitest';

import { renderCardText } from './card-render.js';

const table = (rows: Array<Array<string | number>>, extra: Record<string, unknown> = {}) => ({
  type: 'Table',
  props: { headers: ['Set', 'Boys'], rows, ...extra },
});

describe('renderCardText', () => {
  it('keeps what the parts carry: text, fields, tables and charts', () => {
    const text = renderCardText({
      title: 'Report',
      children: [
        { type: 'Text', props: { content: 'Summary', style: 'bold' } },
        { type: 'Fields', children: [{ type: 'Field', props: { label: 'p95', value: '118 ms' } }] },
        { type: 'Divider' },
        table([['A|1', 12]], { caption: 'Sets', align: ['left', 'right'] }),
        { type: 'Chart', props: { title: 'Mix', chart: { type: 'pie', segments: [{ label: 'Latin', value: 3 }] } } },
        {
          type: 'Chart',
          props: {
            title: 'Trend',
            chart: {
              type: 'bar',
              categories: ['Mon'],
              xLabel: 'Day',
              yLabel: 'Marks %',
              series: [{ name: 'Lessons', values: [5] }],
            },
          },
        },
      ],
    });
    expect(text).toBe(
      [
        'Report',
        'Summary',
        'p95: 118 ms',
        'Sets\n\n| Set | Boys |\n| :--- | ---: |\n| A\\|1 | 12 |',
        'Mix\n\n|  | Value |\n| --- | --- |\n| Latin | 3 |',
        'Trend (Marks %)\n\n| Day | Lessons |\n| --- | --- |\n| Mon | 5 |',
      ].join('\n\n'),
    );
  });

  it('keeps a row on one line whatever line break is in a cell', () => {
    for (const cell of ['a\nb', 'a\r\nb', 'a\rb', 'a b', 'a b']) {
      for (const tables of ['pipe', 'code'] as const) {
        expect(renderCardText({ children: [table([[cell, 1]])] }, undefined, { tables })).toMatch(/\ba b\b/);
      }
    }
  });

  it('draws a table for a phone as an aligned code block, cells untouched', () => {
    const text = renderCardText(
      {
        children: [
          table([
            ['2*3', 12],
            ['A|1', 4],
          ]),
        ],
      },
      undefined,
      { tables: 'code' },
    );
    expect(text).toBe(['```', 'Set  Boys', '---  ----', '2*3  12', 'A|1  4', '```'].join('\n'));
  });

  it('takes the fallback as the plain version of the card', () => {
    const card = { title: 'T', children: [table([['A', 1]])] };
    expect(renderCardText(card, 'Plain')).toBe('Plain');
    expect(renderCardText({ title: 'T', children: ['x'] }, 'Plain')).toBe('Plain');
  });

  it('prefers parts only when the channel asks and a part has something to show', () => {
    const options = { partsOverFallback: true };
    expect(renderCardText({ children: [table([['A', 1]])] }, 'Plain', options)).toContain('| A | 1 |');
    expect(renderCardText({ title: 'T', children: [{ type: 'Divider' }] }, 'Plain', options)).toBe('Plain');
    expect(renderCardText({ title: 'T', children: ['x'] }, 'Plain', options)).toBe('Plain');
  });

  it('adds a link unless the text holds that very URL', () => {
    const actions = [{ label: 'R', url: 'https://a.org/report' }];
    expect(renderCardText({ children: ['see https://a.org/report'], actions })).toBe('see https://a.org/report');
    expect(renderCardText({ children: ['see https://a.org/report-2024'], actions })).toBe(
      'see https://a.org/report-2024\n\nR: https://a.org/report',
    );
    // A longer URL, whatever character continues it, does not hold this one.
    for (const longer of ['https://a.org/report;v=2', 'https://a.org/report:2', 'https://a.org/report(1)']) {
      expect(renderCardText({ children: [`see ${longer}`], actions })).toBe(`see ${longer}\n\nR: https://a.org/report`);
    }
    // Nor does one that only carries it, which leads somewhere else.
    const carried = 'https://other.example/?next=https://a.org/report';
    expect(renderCardText({ children: [carried], actions })).toBe(`${carried}\n\nR: https://a.org/report`);
    expect(renderCardText({ children: ['[https://x.org](https://a.org/report)'], actions })).toBe(
      '[https://x.org](https://a.org/report)',
    );
    // Punctuation that ends the sentence or closes a bracket is not part of it.
    for (const said of ['see https://a.org/report.', 'see https://a.org/report, then', '(https://a.org/report)']) {
      expect(renderCardText({ children: [said], actions })).toBe(said);
    }
  });

  it('refuses an invalid card as the bridge does, naming what to fix', () => {
    const invalid: unknown[] = [
      table([[{ toString: 1 } as unknown as string, 1]]),
      { type: 'Chart', props: { title: 'Mix', chart: { type: 'pie', segments: [] } } },
      { type: 'Table', props: { headers: [], rows: [[]] } },
      { type: 'Nonsense' },
    ];
    for (const part of invalid) {
      expect(() => renderCardText({ children: [part] })).toThrow(/send_card card refused: children\[0\]/);
    }
  });

  it('leaves ordinary text children and odd non-parts as they were', () => {
    expect(renderCardText({ title: 'T', children: ['a', { text: 'b' }, {}, null, 5] })).toBe('T\n\na\n\nb');
  });
});
