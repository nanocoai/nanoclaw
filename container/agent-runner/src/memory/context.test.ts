import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import {
  MEMORY_HOOK_BUDGET_CHARS,
  MEMORY_HOOK_MIN_BUDGET_CHARS,
  MEMORY_INDEX_CAP_CHARS,
  MEMORY_TRUNCATION_MARKER,
  renderMemorySection,
} from './context.js';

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
  it('inlines existing untyped memory without blocking it', () => {
    writeMemoryTree('# Memory Index\n- [Casa](projects/casa.md)\n', 'custom doctrine\n');

    const section = renderMemorySection(BASE);

    expect(section).toContain('## Memory');
    expect(section).toContain('files on disk are authoritative');
    expect(section).toContain('Open Knowledge Format (OKF) v0.1 bundle');
    expect(section).toContain('- [Casa](projects/casa.md)');
    expect(section).toContain('custom doctrine');
    expect(section).not.toContain('Over target size');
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
      expect(index).toHaveLength(MEMORY_INDEX_CAP_CHARS);
      expect(definition.length).toBeGreaterThan(3_000);
      expect(index.startsWith(MEMORY_TRUNCATION_MARKER)).toBe(true);
      expect(index.split('\n')[0]).toContain(path.join(BASE, 'memory', 'index.md'));
      expect(definition.startsWith(MEMORY_TRUNCATION_MARKER)).toBe(true);
      expect(definition.split('\n')[0]).toContain(path.join(BASE, 'memory', 'system', 'definition.md'));
    });
  }

  it('gives the definition the room a small index leaves unused', () => {
    writeMemoryTree('i'.repeat(2_500), 'd'.repeat(6_500));

    const rendered = renderMemorySection(BASE);

    expect(sections(rendered)).toEqual({ index: 'i'.repeat(2_500), definition: 'd'.repeat(6_500) });
    expect(rendered.length).toBeLessThanOrEqual(MEMORY_HOOK_BUDGET_CHARS);
  });

  it('honors a caller budget above and below the default', () => {
    writeMemoryTree('i'.repeat(5_000), 'd'.repeat(11_000));

    expect(renderMemorySection(BASE, { budgetChars: 20_000 })).toContain('d'.repeat(11_000));

    // Below the minimum there is no room for both notices, so it is raised.
    fs.writeFileSync(path.join(BASE, 'instructions.prepend.md'), 'p'.repeat(13_000));
    for (const budgetChars of [3_000, MEMORY_HOOK_MIN_BUDGET_CHARS, 1]) {
      const small = renderMemorySection(BASE, { budgetChars });
      expect(small.length).toBeLessThanOrEqual(Math.max(budgetChars, MEMORY_HOOK_MIN_BUDGET_CHARS));
      expect(sections(small).index).toContain('index.md in full from disk');
      expect(sections(small).definition).toContain('definition.md in full from disk');
    }
  });

  it('marks a file too large to read whole as cut, even when the budget has room', () => {
    writeMemoryTree('# Index', 'd'.repeat(300_000));

    const { definition } = sections(renderMemorySection(BASE, { budgetChars: 400_000 }));

    expect(definition.startsWith(`${MEMORY_TRUNCATION_MARKER} only the start of this 300,000-char file`)).toBe(true);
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

  it('names files already over target in one line, without cutting them', () => {
    writeMemoryTree('i'.repeat(4_500), '# Definition');
    fs.writeFileSync(path.join(BASE, 'instructions.prepend.md'), 'p'.repeat(13_000));

    const rendered = renderMemorySection(BASE);
    const notices = rendered.split('\n').filter((line) => line.startsWith('Over target size'));

    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain('memory/index.md (4,500 of 4,000 target chars)');
    expect(notices[0]).toContain('instructions.prepend.md (13,000 of 12,000 target chars)');
    expect(notices[0]).not.toContain('definition.md');
    expect(rendered).toContain('i'.repeat(4_500));
    expect(rendered).not.toContain(MEMORY_TRUNCATION_MARKER);
  });
});
