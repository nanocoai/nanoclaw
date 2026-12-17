/**
 * GitHub factory auth: a token keeps token mode, and GITHUB_APP_ID +
 * GITHUB_PRIVATE_KEY (optional GITHUB_INSTALLATION_ID) authenticate as a
 * GitHub App, so the channel can run as an identity other than a user account.
 */
import { generateKeyPairSync } from 'crypto';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelRegistration } from './adapter.js';

const registrations = vi.hoisted(() => new Map<string, ChannelRegistration>());
const env = vi.hoisted(() => ({ values: {} as Record<string, string> }));
const configs = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('@chat-adapter/github', async (importOriginal) => {
  const real = await importOriginal<typeof import('@chat-adapter/github')>();
  return {
    ...real,
    createGitHubAdapter: (config: Parameters<typeof real.createGitHubAdapter>[0]) => {
      configs.push(config as Record<string, unknown>);
      return real.createGitHubAdapter(config);
    },
  };
});

vi.mock('./channel-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./channel-registry.js')>()),
  registerChannelAdapter: (name: string, registration: ChannelRegistration) => registrations.set(name, registration),
}));

vi.mock('../env.js', () => ({ readEnvFile: () => env.values }));

await import('./github.js');

const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();

function build(values: Record<string, string>) {
  env.values = { GITHUB_WEBHOOK_SECRET: 'whsec', GITHUB_BOT_USERNAME: 'nanoclaw-bot', ...values };
  configs.length = 0;
  const bridge = registrations.get('github')!.factory();
  return { bridge, config: configs[0] };
}

describe('github factory', () => {
  beforeEach(() => {
    env.values = {};
  });

  it('uses the token when GITHUB_TOKEN is set, even with App credentials', () => {
    const { bridge, config } = build({
      GITHUB_TOKEN: 'github_pat_x',
      GITHUB_APP_ID: '123',
      GITHUB_PRIVATE_KEY: privateKey,
    });
    expect(bridge).not.toBeNull();
    expect(config).toEqual({ token: 'github_pat_x', webhookSecret: 'whsec', userName: 'nanoclaw-bot' });
  });

  it('authenticates as a GitHub App pinned to GITHUB_INSTALLATION_ID', () => {
    const { bridge, config } = build({
      GITHUB_APP_ID: '123',
      GITHUB_PRIVATE_KEY: privateKey,
      GITHUB_INSTALLATION_ID: '456',
    });
    expect(bridge).not.toBeNull();
    expect(config).toEqual({
      appId: '123',
      privateKey,
      installationId: 456,
      webhookSecret: 'whsec',
      userName: 'nanoclaw-bot',
    });
  });

  it('leaves the installation to each webhook when GITHUB_INSTALLATION_ID is unset', () => {
    const { bridge, config } = build({ GITHUB_APP_ID: '123', GITHUB_PRIVATE_KEY: privateKey });
    expect(bridge).not.toBeNull();
    expect(config.appId).toBe('123');
    expect(config).not.toHaveProperty('installationId');
  });

  it('returns null without a token or a complete App pair', () => {
    expect(build({}).bridge).toBeNull();
    expect(build({ GITHUB_APP_ID: '123' }).bridge).toBeNull();
    expect(build({ GITHUB_PRIVATE_KEY: privateKey }).bridge).toBeNull();
  });
});
