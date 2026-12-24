import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

import { run } from './timezone.js';

it.each([
  [undefined, 'America/New_York'],
  ['Asia/Istanbul', 'Europe/Istanbul'],
  ['Singapore', 'Asia/Singapore'],
  ['America/Montreal', 'America/Toronto'],
  ['+02:00', '+02:00'],
])('resolves --tz %s before the saved lowercase timezone and the UTC host', async (tz, expected) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-timezone-'));
  const file = path.join(root, '.env');
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('TZ', 'UTC');
  try {
    fs.writeFileSync(file, 'TZ=america/new_york\n');
    await run(tz ? ['--tz', tz] : []);
    expect(fs.readFileSync(file, 'utf8')).toBe(`TZ=${expected}\n`);
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
