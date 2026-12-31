/**
 * Wiring tests for the per-adapter boot budget: NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS
 * bounds each adapter's setup() in initChannelAdapters and startChannelAdapter,
 * so one channel whose setup never settles (e.g. an adapter awaiting a dead
 * local daemon forever) can no longer hang the host's boot. A bad value falls
 * back to the built-in default with one warning.
 *
 * `readEnvFile` is wrapped so a developer's own `.env` cannot leak into the
 * "unset" case: it returns {} unless a test points it at a temp project root,
 * where the real parser reads a real `.env` with config.ts's own key list.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ChannelAdapter, ChannelSetup } from './adapter.js';

const envState = vi.hoisted(() => ({ root: undefined as string | undefined }));
vi.mock('../env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env.js')>();
  return {
    ...actual,
    readEnvFile: (keys: string[]) => (envState.root ? actual.readEnvFile(keys, envState.root) : {}),
  };
});
const warn = vi.fn();
const errorLog = vi.fn();
vi.mock('../log.js', () => ({ log: { debug: vi.fn(), info: vi.fn(), warn, error: errorLog } }));

const DEFAULT_TIMEOUT_MS = 30_000;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function loadWith(env: Record<string, string>) {
  vi.resetModules();
  warn.mockClear();
  errorLog.mockClear();
  vi.stubEnv('NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS', env.NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS ?? '');
  return import('./channel-registry.js');
}

async function loadWithDotEnv(dotEnv: string, env: Record<string, string> = {}) {
  envState.root = fs.mkdtempSync(path.join(os.tmpdir(), 'nanoclaw-setup-timeout-'));
  fs.writeFileSync(path.join(envState.root, '.env'), dotEnv);
  return loadWith(env);
}

afterEach(() => {
  if (envState.root) fs.rmSync(envState.root, { recursive: true, force: true });
  envState.root = undefined;
  vi.unstubAllEnvs();
  vi.resetModules();
});

function mockSetupFn(): ChannelSetup {
  return {
    onInbound: () => {},
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: () => {},
  };
}

/** An adapter whose setup() hangs, resolves late, or rejects late — the shapes
 *  that used to be able to hang boot or leak an unhandled rejection. */
function makeAdapter(
  channelType: string,
  behavior: 'never' | 'slow' | 'late-resolve' | 'late-reject',
  slowMs = 0,
): ChannelAdapter {
  return {
    name: channelType,
    channelType,
    supportsThreads: false,
    async setup() {
      if (behavior === 'never') {
        await new Promise<void>(() => {});
        return;
      }
      if (behavior !== 'slow') await sleep(slowMs);
      if (behavior === 'late-reject') throw new Error('late failure after the budget was spent');
    },
    async teardown() {},
    isConnected() {
      return false;
    },
    async deliver() {
      return undefined;
    },
    async setTyping() {},
  };
}

describe('channel setup boot budget — env resolution', () => {
  it('defaults to 30 s when unset, with no warning', async () => {
    const reg = await loadWith({});
    expect(reg.CHANNEL_SETUP_TIMEOUT_MS).toBe(DEFAULT_TIMEOUT_MS);
    expect(warn).not.toHaveBeenCalled();
  });

  it('falls back to the default with one warning for invalid or out-of-range values', async () => {
    for (const bad of ['soon', '0', '500', String(600_001)]) {
      const reg = await loadWith({ NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS: bad });
      expect(reg.CHANNEL_SETUP_TIMEOUT_MS).toBe(DEFAULT_TIMEOUT_MS);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS');
    }
  });

  it('reads the override from .env through the real parser', async () => {
    const reg = await loadWithDotEnv('NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS=5000\n');
    expect(reg.CHANNEL_SETUP_TIMEOUT_MS).toBe(5000);
    expect(warn).not.toHaveBeenCalled();
  });

  it('process env wins over .env', async () => {
    const reg = await loadWithDotEnv('NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS=5000\n', {
      NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS: '3000',
    });
    expect(reg.CHANNEL_SETUP_TIMEOUT_MS).toBe(3000);
    expect(warn).not.toHaveBeenCalled();
  });
});

describe('channel setup boot budget — initChannelAdapters', () => {
  it('skips a setup that never settles and keeps booting the other channels', async () => {
    const reg = await loadWith({ NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS: '1000' });
    reg.registerChannelAdapter('hangy', { factory: () => makeAdapter('hangy', 'never') });
    reg.registerChannelAdapter('healthy', { factory: () => makeAdapter('healthy', 'slow', 20) });

    const started = Date.now();
    await reg.initChannelAdapters(mockSetupFn);
    // The budget bounds the wait; boot does not block on the hung channel.
    expect(Date.now() - started).toBeLessThan(4_500);

    const active = reg.getActiveAdapters();
    expect(active.find((a) => a.channelType === 'healthy')).toBeDefined();
    expect(active.find((a) => a.channelType === 'hangy')).toBeUndefined();
    // The skipped channel is logged, not silent.
    expect(errorLog).toHaveBeenCalledWith(
      'Failed to start channel adapter',
      expect.objectContaining({ channel: 'hangy' }),
    );
  }, 10_000);

  it('lets a slow-but-within-budget setup register', async () => {
    const reg = await loadWith({ NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS: '2000' });
    const slow = makeAdapter('slow-channel', 'slow', 300);
    reg.registerChannelAdapter('slow-channel', { factory: () => slow });

    await reg.initChannelAdapters(mockSetupFn);

    expect(reg.getChannelAdapter('slow-channel')).toBe(slow);
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('never registers a setup that settles after the budget was spent, and its late rejection stays absorbed', async () => {
    const reg = await loadWith({ NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS: '1000' });
    reg.registerChannelAdapter('late-resolve', { factory: () => makeAdapter('late-resolve', 'late-resolve', 1800) });
    reg.registerChannelAdapter('late-reject', { factory: () => makeAdapter('late-reject', 'late-reject', 1800) });

    await reg.initChannelAdapters(mockSetupFn);
    expect(reg.getActiveAdapters()).toHaveLength(0);

    // The abandoned setup promises keep running in the background. Give them
    // time to settle and prove nothing surfaces as an unhandled rejection.
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    await sleep(2500);
    process.off('unhandledRejection', onUnhandled);
    expect(unhandled).toHaveLength(0);
    expect(reg.getActiveAdapters()).toHaveLength(0);
  }, 10_000);
});

describe('channel setup boot budget — startChannelAdapter (hot-start)', () => {
  it('rejects a hot-started adapter whose setup never settles', async () => {
    const reg = await loadWith({ NANOCLAW_CHANNEL_SETUP_TIMEOUT_MS: '1000' });
    reg.registerChannelAdapter('hangy', { factory: () => makeAdapter('hangy', 'never') });
    // initChannelAdapters must have run for the hot-start seam to exist; the
    // hung channel is skipped there exactly as at boot.
    await reg.initChannelAdapters(mockSetupFn);
    expect(reg.getActiveAdapters()).toHaveLength(0);

    const started = Date.now();
    const err = await reg.startChannelAdapter('hangy').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(reg.ChannelSetupTimeoutError);
    expect(Date.now() - started).toBeLessThan(4_500);
    expect(reg.getActiveAdapters()).toHaveLength(0);
  }, 10_000);
});
