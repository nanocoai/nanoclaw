import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import {
  MEMORY_HOOK_BUDGET_CHARS,
  MEMORY_HOOK_MIN_BUDGET_CHARS,
  MEMORY_TRUNCATION_MARKER,
  renderMemorySection,
} from './context.js';
import { MEMORY_INDEX_SHARE } from './context-files.js';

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

  it('honors a caller budget above and below the default', () => {
    writeMemoryTree('i'.repeat(5_000), 'd'.repeat(11_000));

    expect(renderMemorySection(BASE, { budgetChars: 20_000 })).toContain('d'.repeat(11_000));

    // Below the minimum there is no room for both notices, so it is raised.
    for (const budgetChars of [3_000, MEMORY_HOOK_MIN_BUDGET_CHARS, 1]) {
      const small = renderMemorySection(BASE, { budgetChars });
      const effectiveBudget = Math.max(budgetChars, MEMORY_HOOK_MIN_BUDGET_CHARS);
      expect(small.length).toBeLessThanOrEqual(effectiveBudget);
      expect(sections(small).index).toContain(
        `exceeded the ${effectiveBudget.toLocaleString('en-US')}-char hook limit`,
      );
      expect(sections(small).index).toContain('index.md in full from disk');
      expect(sections(small).definition).toContain('definition.md in full from disk');
    }
  });

  it('marks a file too large to read whole as cut, even when the budget has room', () => {
    writeMemoryTree('# Index', 'd'.repeat(300_000));

    const { definition } = sections(renderMemorySection(BASE, { budgetChars: 400_000 }));

    expect(definition.startsWith(MEMORY_TRUNCATION_MARKER)).toBe(true);
    expect(definition.split('\n')[0]).toContain('this 300,000-char file');
  });

  it('keeps the definition notice or placeholder at the minimum budget when unavailable or whitespace-prefixed', () => {
    fs.mkdirSync(path.join(BASE, 'memory'), { recursive: true });
    fs.writeFileSync(path.join(BASE, 'memory', 'index.md'), 'i'.repeat(10_000));
    const missing = renderMemorySection(BASE, { budgetChars: MEMORY_HOOK_MIN_BUDGET_CHARS });
    expect(missing.length).toBeLessThanOrEqual(MEMORY_HOOK_MIN_BUDGET_CHARS);
    expect(sections(missing).definition).toBe('(unavailable during this hook invocation)');

    writeMemoryTree('i'.repeat(10_000), ' '.repeat(270_000) + '# Definition');
    const whitespace = renderMemorySection(BASE, { budgetChars: MEMORY_HOOK_MIN_BUDGET_CHARS });
    expect(whitespace.length).toBeLessThanOrEqual(MEMORY_HOOK_MIN_BUDGET_CHARS);
    expect(sections(whitespace).definition).toContain('definition.md in full from disk');
  });

  it('never splits a surrogate pair, wherever the cut lands', () => {
    // Two offsets, so one of them puts the cut inside a pair.
    for (const prefix of ['', 'x']) {
      writeMemoryTree(prefix + '\ud83d\ude00'.repeat(6_000), prefix + '\ud83d\ude00'.repeat(6_000));

      expect(renderMemorySection(BASE).isWellFormed()).toBe(true);
    }
  });
});
