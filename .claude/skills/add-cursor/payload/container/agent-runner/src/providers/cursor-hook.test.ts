import { describe, expect, it } from 'bun:test';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { hookPayload, resolveSource } from './cursor-hook.js';

describe('cursor-hook adapter', () => {
  it('maps --compact onto the compact memory source', () => {
    expect(resolveSource(['--compact'], '')).toBe('compact');
  });

  it('reads Cursor stdin source when present', () => {
    expect(resolveSource([], JSON.stringify({ source: 'clear' }))).toBe('clear');
    expect(resolveSource([], JSON.stringify({ source: 'resume' }))).toBe('resume');
  });

  it('treats sessionStart (no source field) as startup', () => {
    expect(resolveSource([], '{}')).toBe('startup');
    expect(resolveSource([], 'not-json')).toBe('startup');
  });

  it('answers sessionStart with nothing, because the provider prepends memory to the first prompt', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-memory-hook-'));
    try {
      fs.mkdirSync(path.join(base, 'memory', 'system'), { recursive: true });
      fs.writeFileSync(path.join(base, 'memory', 'index.md'), '# Cursor memory sentinel\n');
      fs.writeFileSync(path.join(base, 'memory', 'system', 'definition.md'), '# Memory definition\n');

      for (const source of ['startup', 'clear', 'resume'] as const) {
        expect(hookPayload(source, base)).toEqual({});
      }
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });

  it('returns user_message on compact, the field Cursor forwards into preCompact', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cursor-memory-hook-'));
    try {
      fs.mkdirSync(path.join(base, 'memory', 'system'), { recursive: true });
      fs.writeFileSync(path.join(base, 'memory', 'index.md'), '# Cursor memory sentinel\n');
      fs.writeFileSync(path.join(base, 'memory', 'system', 'definition.md'), '# Memory definition\n');

      const payload = hookPayload('compact', base);
      expect(payload).toEqual({ user_message: expect.stringContaining('Cursor memory sentinel') });
    } finally {
      fs.rmSync(base, { recursive: true, force: true });
    }
  });
});
