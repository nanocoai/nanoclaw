import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const host = vi.hoisted(() => ({ root: '', events: [] as string[] }));

vi.mock('child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('child_process')>()),
  execSync: vi.fn(() => {
    throw new Error('execSync is not expected on the pull path');
  }),
  spawnSync: vi.fn((cmd: string, args: string[] = []) => {
    if (cmd === 'docker' && args[0] === 'info') return { status: 0, stdout: '', stderr: '' };
    if (cmd === 'bash' && String(args[0]).endsWith('pull.sh')) {
      host.events.push('pull');
      return { status: 0 };
    }
    if (cmd === 'docker' && args[0] === 'image') return { status: 0, stdout: 'ghcr.io/x/agent@sha256:abc\n' };
    if (cmd === 'docker' && args[0] === 'run') {
      host.events.push('smoke-test');
      return { status: 0, stdout: 'Container OK\n', stderr: '' };
    }
    throw new Error(`Unexpected spawnSync: ${cmd} ${args.join(' ')}`);
  }),
}));
vi.mock('./platform.js', () => ({ commandExists: () => true, getPlatform: () => 'linux' }));
vi.mock('./install-cred-helper.js', () => ({ refreshInstalledCredentialHelper: vi.fn() }));
vi.mock('./status.js', () => ({ emitStatus: vi.fn() }));
vi.mock('../src/log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('./registry-reconcile.js', () => ({
  // Async like the real one: the result only exists after a later tick.
  reconcileDerivedImages: vi.fn(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    host.events.push('reconciled');
    return { cleared: ['ag1'], removed: ['ag1-image'], notRemoved: [], foreign: [] };
  }),
}));

import { log } from '../src/log.js';
import { run } from './container.js';
import { emitStatus } from './status.js';

beforeEach(() => {
  host.root = fs.mkdtempSync(path.join(os.tmpdir(), 'nc-container-'));
  host.events = [];
  vi.spyOn(process, 'cwd').mockReturnValue(host.root);
  vi.stubEnv('NANOCLAW_HARDENED_IMAGE', 'true');
  vi.stubEnv('NANOCLAW_AGENT_IMAGE_REF', '');
  vi.mocked(log.info).mockClear();
  vi.mocked(log.error).mockClear();
  vi.mocked(emitStatus).mockClear();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(host.root, { recursive: true, force: true });
});

describe('container step, pull path', () => {
  it('waits for the derived-image reconcile and logs its counts, not an error', async () => {
    await run([]);

    expect(log.error).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith('Derived agent-group images reconciled', {
      cleared: 1,
      removed: 1,
      foreign: 0,
    });
    // The image test runs only after the reconcile has finished.
    expect(host.events).toEqual(['pull', 'reconciled', 'smoke-test']);
    expect(vi.mocked(emitStatus).mock.calls.at(-1)?.[1]).toMatchObject({ SOURCE: 'pull', STATUS: 'success' });
  });
});
