import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import fs from 'fs';
import path from 'path';

import { runBun, type RunBunResult } from '../test-utils/run-bun.js';

const BASE = '/tmp/nanoclaw-memory-hook-test';

function runHook(input: string, ...args: string[]): Promise<RunBunResult> {
  return runBun([path.join(import.meta.dir, 'hook.ts'), BASE, ...args], input);
}

beforeEach(() => {
  fs.rmSync(BASE, { recursive: true, force: true });
  fs.mkdirSync(path.join(BASE, 'memory', 'system'), { recursive: true });
  fs.writeFileSync(path.join(BASE, 'memory', 'index.md'), '# Memory Index\n');
  fs.writeFileSync(path.join(BASE, 'memory', 'system', 'definition.md'), '# Definition\n');
});

afterEach(() => fs.rmSync(BASE, { recursive: true, force: true }));

describe('memory-hook script', () => {
  it('prints live memory for a new context', async () => {
    const proc = await runHook(JSON.stringify({ source: 'startup' }));

    expect(proc.exitCode).toBe(0);
    expect(proc.stdout).toContain('## Memory');
  });

  it('takes a budget argument, and falls back to the default for an invalid one', async () => {
    fs.writeFileSync(path.join(BASE, 'memory', 'system', 'definition.md'), 'd'.repeat(12_000));
    const input = JSON.stringify({ source: 'startup' });
    const [raised, invalid] = await Promise.all([runHook(input, '20000'), runHook(input, 'lots')]);

    expect(raised.stdout).toContain('d'.repeat(12_000));
    expect(invalid.stdout.trimEnd().length).toBeLessThanOrEqual(9_800);
    expect(invalid.stdout).toContain('[TRUNCATED:');
  });

  it('prints nothing for resume', async () => {
    const proc = await runHook(JSON.stringify({ source: 'resume' }));

    expect(proc.exitCode).toBe(0);
    expect(proc.stdout).toBe('');
  });

  it('fails closed for missing or malformed source input', async () => {
    expect((await runHook('{}')).stdout).toBe('');
    expect((await runHook('{not-json')).stdout).toBe('');
  });
});
