import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';

import { run } from './timezone.js';

it('keeps a saved lowercase timezone when setup runs again on a UTC host', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-timezone-'));
  const file = path.join(root, '.env');
  const cwd = vi.spyOn(process, 'cwd').mockReturnValue(root);
  vi.stubEnv('TZ', 'UTC');
  try {
    fs.writeFileSync(file, 'TZ=america/new_york\n');
    await run([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('TZ=America/New_York\n');
  } finally {
    cwd.mockRestore();
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
