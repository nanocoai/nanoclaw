/**
 * GitHub channel adapter (v2) — uses Chat SDK bridge.
 * PR comment threads as conversations. Authenticates with a token or as a
 * GitHub App.
 * Self-registers on import.
 */
import { createGitHubAdapter } from '@chat-adapter/github';

import { readEnvFile } from '../env.js';
import type { ChannelDefaults } from './adapter.js';
import { createChatSdkBridge } from './chat-sdk-bridge.js';
import { registerChannelAdapter } from './channel-registry.js';

/**
 * Dedicated bot identity. group threads:true — every issue/PR comment thread
 * is its own conversation and session (the long-standing GitHub behavior,
 * now declared instead of forced by supportsThreads alone).
 */
const GITHUB_DEFAULTS: ChannelDefaults = {
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'request_approval' },
  group: { engageMode: 'mention', threads: true, unknownSenderPolicy: 'request_approval' },
  mentions: 'platform',
};

/**
 * A token wins, so existing installs keep their identity. Otherwise a GitHub
 * App (GITHUB_APP_ID + GITHUB_PRIVATE_KEY) authenticates as its `<slug>[bot]`
 * user. GITHUB_INSTALLATION_ID pins one installation; without it the adapter
 * takes the installation from each webhook.
 */
function githubAuth(
  env: Record<string, string>,
): { token: string } | { appId: string; privateKey: string; installationId?: number } | null {
  if (env.GITHUB_TOKEN) return { token: env.GITHUB_TOKEN };
  if (!env.GITHUB_APP_ID || !env.GITHUB_PRIVATE_KEY) return null;
  const installationId = Number(env.GITHUB_INSTALLATION_ID);
  return {
    appId: env.GITHUB_APP_ID,
    privateKey: env.GITHUB_PRIVATE_KEY,
    ...(installationId > 0 ? { installationId } : {}),
  };
}

registerChannelAdapter('github', {
  factory: () => {
    const env = readEnvFile([
      'GITHUB_TOKEN',
      'GITHUB_APP_ID',
      'GITHUB_PRIVATE_KEY',
      'GITHUB_INSTALLATION_ID',
      'GITHUB_WEBHOOK_SECRET',
      'GITHUB_BOT_USERNAME',
    ]);
    const auth = githubAuth(env);
    if (!auth) return null;
    const githubAdapter = createGitHubAdapter({
      ...auth,
      webhookSecret: env.GITHUB_WEBHOOK_SECRET,
      userName: env.GITHUB_BOT_USERNAME,
    });
    return createChatSdkBridge({
      adapter: githubAdapter,
      concurrency: 'queue',
      supportsThreads: true,
      defaults: GITHUB_DEFAULTS,
    });
  },
  defaults: GITHUB_DEFAULTS,
});
