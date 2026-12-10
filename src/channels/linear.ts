/**
 * Linear channel adapter (v2) — uses Chat SDK bridge.
 * Issue comment threads as conversations.
 * Self-registers on import.
 *
 * Default ('comments' mode): every issue comment is forwarded through the
 * bridge's onNewMessage catch-all. With LINEAR_MODE=agent-sessions and an
 * OAuth app, the adapter handles Linear Agents API AgentSessionEvent webhooks
 * instead: the app is @-mentioned or assigned, and each agent session is a
 * thread whose replies post as agent activities.
 */
import { createLinearAdapter } from '@chat-adapter/linear';

import { readEnvFile } from '../env.js';
import type { ChannelDefaults } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerChannelAdapter } from './channel-registry.js';

/**
 * Comment webhooks carry no mention signal, so in 'comments' mode mention
 * modes can never fire — creation surfaces must refuse them ('never'). In
 * 'agent-sessions' mode every event is addressed to the app, so pattern '.'
 * engages on exactly those. Group
 * wirings default to pattern '.' (every comment engages) with per-issue
 * threads. Auto-create can't fire without isMention, so unknownSenderPolicy
 * is declared for uniformity only.
 */
const LINEAR_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'request_approval' },
  group: { engageMode: 'pattern', engagePattern: '.', threads: true, unknownSenderPolicy: 'request_approval' },
  mentions: 'never',
};

registerChannelAdapter('linear', {
  factory: () => {
    const env = readEnvFile([
      'LINEAR_API_KEY',
      'LINEAR_CLIENT_ID',
      'LINEAR_CLIENT_SECRET',
      'LINEAR_WEBHOOK_SECRET',
      'LINEAR_BOT_USERNAME',
      'LINEAR_TEAM_KEY',
      'LINEAR_MODE',
    ]);
    if (!env.LINEAR_API_KEY && !env.LINEAR_CLIENT_ID) return null;

    // A top-level clientId/clientSecret selects the adapter's multi-tenant
    // OAuth install flow, which NanoClaw doesn't run; one workspace uses the
    // client credentials grant.
    const auth = env.LINEAR_CLIENT_ID
      ? { clientCredentials: { clientId: env.LINEAR_CLIENT_ID, clientSecret: env.LINEAR_CLIENT_SECRET } }
      : { apiKey: env.LINEAR_API_KEY };

    const mode = env.LINEAR_MODE === 'agent-sessions' ? 'agent-sessions' : 'comments';
    const linearAdapter = createLinearAdapter({
      ...auth,
      webhookSecret: env.LINEAR_WEBHOOK_SECRET,
      userName: env.LINEAR_BOT_USERNAME,
      mode,
    });

    // Override channelIdFromThreadId to return a team-based channel ID.
    // The upstream adapter returns per-issue UUIDs which creates a new
    // messaging group for every issue. We want one group per team.
    const teamKey = env.LINEAR_TEAM_KEY || 'default';
    linearAdapter.channelIdFromThreadId = () => `linear:${teamKey}`;

    return createChatSdkBridge({
      adapter: linearAdapter,
      concurrency: 'queue',
      supportsThreads: true,
      defaults: LINEAR_DEFAULTS,
      // A session's mid-turn messages become Thoughts; only the reply is its Response.
      streamTurns: mode === 'agent-sessions',
    });
  },
  defaults: LINEAR_DEFAULTS,
});
