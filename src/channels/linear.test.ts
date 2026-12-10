/**
 * Linear factory config: an OAuth app authenticates with client credentials
 * (top-level clientId/clientSecret would select the adapter's multi-tenant
 * install flow), and LINEAR_MODE=agent-sessions opts into the Agents API.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChannelRegistration } from './adapter.js';

const registrations = vi.hoisted(() => new Map<string, ChannelRegistration>());
const env = vi.hoisted(() => ({ values: {} as Record<string, string> }));
const configs = vi.hoisted(() => [] as Array<Record<string, unknown>>);

vi.mock('@chat-adapter/linear', async (importOriginal) => {
  const real = await importOriginal<typeof import('@chat-adapter/linear')>();
  return {
    ...real,
    createLinearAdapter: (config: Parameters<typeof real.createLinearAdapter>[0]) => {
      configs.push(config as Record<string, unknown>);
      return real.createLinearAdapter(config);
    },
  };
});

vi.mock('./channel-registry.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./channel-registry.js')>()),
  registerChannelAdapter: (name: string, registration: ChannelRegistration) => registrations.set(name, registration),
}));

vi.mock('../env.js', () => ({ readEnvFile: () => env.values }));

await import('./linear.js');

function build(values: Record<string, string>) {
  env.values = { LINEAR_WEBHOOK_SECRET: 'whsec', LINEAR_TEAM_KEY: 'ENG', ...values };
  configs.length = 0;
  const bridge = registrations.get('linear')!.factory();
  return { bridge, config: configs[0] };
}

describe('linear factory', () => {
  beforeEach(() => {
    env.values = {};
  });

  it('uses client credentials for an OAuth app and defaults to comments mode', () => {
    const { bridge, config } = build({ LINEAR_CLIENT_ID: 'cid', LINEAR_CLIENT_SECRET: 'csecret' });
    expect(bridge).not.toBeNull();
    expect(config.clientCredentials).toEqual({ clientId: 'cid', clientSecret: 'csecret' });
    expect(config).not.toHaveProperty('clientId');
    expect(config.mode).toBe('comments');
  });

  it('passes LINEAR_MODE=agent-sessions through', () => {
    const { config } = build({
      LINEAR_CLIENT_ID: 'cid',
      LINEAR_CLIENT_SECRET: 'csecret',
      LINEAR_MODE: 'agent-sessions',
    });
    expect(config.mode).toBe('agent-sessions');
  });

  it('falls back to comments for an unknown LINEAR_MODE', () => {
    const { config } = build({ LINEAR_API_KEY: 'lin_api_x', LINEAR_MODE: 'agent-session' });
    expect(config.apiKey).toBe('lin_api_x');
    expect(config.mode).toBe('comments');
  });

  it('returns null without credentials', () => {
    expect(build({}).bridge).toBeNull();
  });
});
