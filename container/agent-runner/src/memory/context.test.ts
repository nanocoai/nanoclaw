import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { MEMORY_HOOK_BUDGET_CHARS, MEMORY_INDEX_SHARE } from './context-files.js';
import { MEMORY_TRUNCATION_MARKER, renderMemorySection } from './context.js';

const BASE = '/tmp/nanoclaw-memory-context-test';

function writeMemoryTree(index: string, definition: string): void {
  fs.mkdirSync(path.join(BASE, 'memory', 'system'), { recursive: true });
  fs.writeFileSync(path.join(BASE, 'memory', 'index.md'), index);
  fs.writeFileSync(path.join(BASE, 'memory', 'system', 'definition.md'), definition);
}

function sections(rendered: string): { index: string; definition: string } {
  const [head, definition] = rendered.split('\n### memory/system/definition.md\n\n');
  return { index: head.split('\n### memory/index.md\n\n')[1].trimEnd(), definition: definition.trimEnd() };
}

beforeEach(() => {
  fs.rmSync(BASE, { recursive: true, force: true });
  fs.mkdirSync(BASE, { recursive: true });
});

afterEach(() => fs.rmSync(BASE, { recursive: true, force: true }));

describe('renderMemorySection', () => {
  it('shows headings only when the budget leaves no room for the files', () => {
    writeMemoryTree('i'.repeat(500), 'd'.repeat(500));
    expect(renderMemorySection(BASE, { budgetChars: 1 })).not.toContain('d'.repeat(10));
  });

  it('inlines existing untyped memory with minimal headings only', () => {
    writeMemoryTree('# Memory Index\n- [Casa](projects/casa.md)\n', 'custom doctrine\n');

    const section = renderMemorySection(BASE);

    expect(section).toStartWith('## Memory\n\n### memory/index.md\n\n');
    expect(section).toContain('- [Casa](projects/casa.md)');
    expect(section).toContain('custom doctrine');
    expect(section).not.toContain(MEMORY_TRUNCATION_MARKER);
  });

  it('degrades without throwing when a file is missing', () => {
    fs.mkdirSync(path.join(BASE, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(BASE, 'memory', 'index.md'), '# Memory Index\n');

    expect(renderMemorySection(BASE)).toContain('unavailable during this hook invocation');
  });

  for (const definitionChars of [7_500, 11_000]) {
    it(`fits a 12,000-char index and a ${definitionChars}-char definition in the shared budget`, () => {
      writeMemoryTree('i'.repeat(12_000), 'd'.repeat(definitionChars));
      fs.writeFileSync(path.join(BASE, 'instructions.prepend.md'), 'p'.repeat(13_000));

      const rendered = renderMemorySection(BASE);
      const { index, definition } = sections(rendered);

      expect(rendered.length).toBeLessThanOrEqual(MEMORY_HOOK_BUDGET_CHARS);
      expect(index).toHaveLength(MEMORY_HOOK_BUDGET_CHARS * MEMORY_INDEX_SHARE);
      expect(definition.length).toBeGreaterThan(3_500);
      expect(index.startsWith(MEMORY_TRUNCATION_MARKER)).toBe(true);
      expect(index.split('\n')[0]).toContain('9,800-char hook limit');
      expect(index.split('\n')[0]).toContain('12,000-char file');
      expect(index.split('\n')[0]).toContain(path.join(BASE, 'memory', 'index.md'));
      expect(definition.startsWith(MEMORY_TRUNCATION_MARKER)).toBe(true);
      expect(definition.split('\n')[0]).toContain(path.join(BASE, 'memory', 'system', 'definition.md'));
    });
  }

  it('does not truncate either file when their combined size fits in the shared budget', () => {
    writeMemoryTree('i'.repeat(2_500), 'd'.repeat(6_500));
    let rendered = renderMemorySection(BASE);
    expect(sections(rendered)).toEqual({ index: 'i'.repeat(2_500), definition: 'd'.repeat(6_500) });
    expect(rendered.length).toBeLessThanOrEqual(MEMORY_HOOK_BUDGET_CHARS);

    // Even when the index is over its share, a compact definition lets both fit uncut.
    writeMemoryTree('i'.repeat(6_200), 'd'.repeat(3_200));
    rendered = renderMemorySection(BASE);
    expect(sections(rendered)).toEqual({ index: 'i'.repeat(6_200), definition: 'd'.repeat(3_200) });
    expect(rendered.length).toBeLessThanOrEqual(MEMORY_HOOK_BUDGET_CHARS);
  });

  it('gives an oversized index the room a small definition leaves unused', () => {
    writeMemoryTree('i'.repeat(12_000), 'd'.repeat(1_000));

    const rendered = renderMemorySection(BASE);
    const { index, definition } = sections(rendered);

    expect(rendered.length).toBeLessThanOrEqual(MEMORY_HOOK_BUDGET_CHARS);
    expect(definition).toBe('d'.repeat(1_000));
    expect(index.length).toBeGreaterThan(8_000);
    expect(index.startsWith(MEMORY_TRUNCATION_MARKER)).toBe(true);
  });

  it('honors the budget a provider passes, and names it in the notice', () => {
    writeMemoryTree('i'.repeat(20_000), 'd'.repeat(20_000));

    const rendered = renderMemorySection(BASE, { budgetChars: 32_000 });

    expect(rendered.length).toBeLessThanOrEqual(32_000);
    expect(rendered.length).toBeGreaterThan(31_900);
    expect(sections(rendered).index).toContain('exceeded the 32,000-char hook limit');
  });

  it('marks a file too large to read whole as cut, even when the budget has room', () => {
    writeMemoryTree('# Index', 'd'.repeat(300_000));

    const { definition } = sections(renderMemorySection(BASE, { budgetChars: 400_000 }));

    expect(definition.startsWith(MEMORY_TRUNCATION_MARKER)).toBe(true);
    expect(definition.split('\n')[0]).toContain('this 300,000-char file');
  });

  it('never splits a surrogate pair, wherever the cut lands', () => {
    // Two offsets, so one of them puts the cut inside a pair.
    for (const prefix of ['', 'x']) {
      writeMemoryTree(prefix + '\ud83d\ude00'.repeat(6_000), prefix + '\ud83d\ude00'.repeat(6_000));

      expect(renderMemorySection(BASE).isWellFormed()).toBe(true);
    }
  });
});
