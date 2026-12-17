/**
 * Microsoft Teams channel adapter (v2) — uses Chat SDK bridge.
 * Self-registers on import.
 */
import { createTeamsAdapter } from '@chat-adapter/teams';

import { readEnvFile } from '../env.js';
import type { ChannelDefaults } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerChannelAdapter } from './channel-registry.js';

/**
 * Dedicated bot app on a threaded platform. 'mention' (not sticky) is the
 * conservative group default; operators upgrade per wiring.
 */
const TEAMS_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'request_approval' },
  group: { engageMode: 'mention', threads: true, unknownSenderPolicy: 'request_approval' },
  mentions: 'platform',
};

/** The adapter's own refusals: each says the thread is not the problem. */
const TEAMS_REFUSALS = new Set(['AUTH_FAILED', 'PERMISSION_DENIED', 'RATE_LIMITED']);

/**
 * Whether a Teams post failed because the reply chain it went to is gone: the
 * adapter's 404. Teams cannot tell a gone reply chain from a gone channel, but a
 * chain has its channel's readers, and a gone channel refuses the top-level post
 * too. Any other status (401, 403, 429, 5xx) means no, and so does an unclear error.
 */
export function isTeamsThreadNotFound(err: unknown): boolean {
  let adapterNotFound = false;
  for (let e = err, depth = 0; e && typeof e === 'object' && depth < 5; depth++) {
    const x = e as {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
      innerHttpError?: { statusCode?: unknown };
      response?: { status?: unknown };
      message?: unknown;
      cause?: unknown;
      originalError?: unknown;
    };
    if (typeof x.code === 'string' && TEAMS_REFUSALS.has(x.code)) return false;
    // The first HTTP status found decides, read where the adapter reads it.
    const status = [x.innerHttpError?.statusCode, x.statusCode, x.status, x.code, x.response?.status].find(
      (s) => typeof s === 'number',
    );
    if (status !== undefined) return status === 404;
    // The adapter's 404, for a refusal that was not an Error and so was not kept.
    if (typeof x.message === 'string' && x.message.startsWith('Resource not found during ')) adapterNotFound = true;
    e = x.cause ?? x.originalError;
  }
  return adapterNotFound;
}

registerChannelAdapter('teams', {
  factory: () => {
    const env = readEnvFile(['TEAMS_APP_ID', 'TEAMS_APP_PASSWORD', 'TEAMS_APP_TENANT_ID', 'TEAMS_APP_TYPE']);
    if (!env.TEAMS_APP_ID) return null;
    const teamsAdapter = createTeamsAdapter({
      appId: env.TEAMS_APP_ID,
      appPassword: env.TEAMS_APP_PASSWORD,
      appType: (env.TEAMS_APP_TYPE as 'SingleTenant' | 'MultiTenant') || undefined,
      appTenantId: env.TEAMS_APP_TENANT_ID || undefined,
    });
    return createChatSdkBridge({
      adapter: teamsAdapter,
      concurrency: 'concurrent',
      supportsThreads: true,
      defaults: TEAMS_DEFAULTS,
      // Spread, so an older core without this option still type-checks (and ignores it).
      ...{ isThreadNotFoundError: isTeamsThreadNotFound },
    });
  },
  defaults: TEAMS_DEFAULTS,
});
